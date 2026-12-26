// Memories that cannot both hold. The merge step only looks inside one set of tags and used to keep both states of a changed fact, so two
// memories of one subject saved under different tags never met and a voice that read both picked one alone. This step (decided 2026-12-19,
// docs/develop/decisions.md, "Memory and skills") works on one archive's valid facts, across every tag:
//
//   - find: each new memory is paired with its nearest older neighbours by the entities and the wording they share, whatever their tags
//     (`planConflictPairs`, mechanical, in a worker thread). Pairs nobody judged yet are worked through newest first, at most `callsPerRun`
//     model calls of `pairsPerCall` pairs a run, so an archive of tens of thousands of facts is covered over several runs. A pair the model
//     judged, contradicting or not, is never asked again (`<bank>.judged.json`). Groups the merge step found contradicting each other join the
//     pairs first (`seeds`);
//   - classify: the memory model sorts each pair into stale state, superseded, detail mismatch, real conflict, different context or intent
//     recorded as a decision, and says which of the two the person cares about first. Every contradicting pair becomes a conflict record in
//     `<bank>.json` beside the cleanup's state, never in Hindsight, like the themes catalogue; a pair has one record whatever the number of runs;
//   - settle: only a stale state or a superseded memory whose NEWER side itself says the older state no longer holds is settled by the cleanup.
//     The model must name the attribute both memories state a value of (`attribute`) and quote, word for word, the span of the newer memory
//     that states the change (`replacingQuote`); the code checks the quote is in the newer text (and not in the older) and has at least three
//     words, and the pair has dates that put the older first and a real overlap score above the settle floor (a pair the merge step brought in
//     is scored like any other). Every verdict echoes the ids of both memories and is dropped when they are not the pair's (a batch answered out of
//     order never settles a pair on another pair's signals). A pair that is still eligible then goes through a confirm pass of its own, one model call
//     for that pair alone: the model quotes the OLDER memory stating the old value of the attribute and the NEWER one stating the new value, the code
//     finds each quote in its own memory and the two quotes must share a term. An older memory that never states the attribute cannot pass. The older side is then INVALIDATED (never deleted) with its reason, and `undoSettled` puts it back. Every
//     other class, and a pair without a valid quote, stays open as a question for the person (`listOpenConflicts`, `answerConflict`);
//   - confirmed: an answer, or a memory the person confirms, is marked confirmed in the same file. The cleanup never invalidates or merges a
//     confirmed memory, and a newer memory contradicting it opens a conflict and never wins by recency.
//
// A pair is a record only with a PROOF (`proveContradiction`, any source, a library pair too): the verdict says same subject and not both holding, and a single-pair
// check then returns two verbatim quotes, one from each side, that state different values of one attribute (each found in its own text and in neither both, at least three
// words, sharing a term, each with its short value found in its own quote, the two values differing once normalised). A pair without it is judged and recorded nowhere. A record made before the proof existed (it has no `proof`) is checked again by `conflict-recheck.mjs`,
// a few a run, oldest first: one that fails is closed as `dismissed`, never as an answer, listed with the cleanup's changes with an undo that reopens it.
//
// The record of a pair, `records[<pair key>]`: `{ id, a, b, class, reason, priority, state, source, eligible, proof?, proposedRewrite?, createdAt, updatedAt,
// settled?, answer?, dismissed?, undoneAt?, reopenedAt?, deferredAt? }`, where `a` is the older memory and `b` the newer, each `{ id, text, type, date, tags }`; `state` is
// `open`, `settled` (by the cleanup, or because a side is gone), `answered` (by the person) or `dismissed` (the re-check found no contradiction: `dismissed` is `{ reason, at, proof }`);
// `proof` is `{ attribute, valueA, valueB, quoteA, quoteB, foundA, foundB, sharedTerms, ok, at }`; `attribute`, `replacingQuote` and `quoteFound` are what the model
// said the two memories state a value of, the span of the newer one it says shows the change and whether the code found that span there, and `confirm`, the
// confirm pass (`{ oldQuote, newQuote, oldFound, newFound, sharedTerms, sharedEntities, ok }`, absent when the pair was not eligible for it); `priority` is 0 for what changes how voices act
// (rules, preferences, decisions, what to ask and what not), 1 for money and dates and 2 for the rest.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { normalizeFact } from "./cleanup.mjs";
import { CONSOLIDATED_STRATEGY, candidatePairs, ensureConsolidatedStrategy, entitiesOf, rareEntities, toolInput, wordsOf } from "./consolidate.mjs";
import { answerLibraryConflict, kindOf } from "./library-answers.mjs";

const timeOf = (value) => {
  const ms = Date.parse(value ?? "");
  return Number.isNaN(ms) ? null : ms;
};
/**
 * The one date of a memory in this step: when it was recorded (`mentioned_at`, the one the memory page shows as retained), else when Hindsight created it,
 * else the event date it carries (`date`). Never the later of them: an event date can lie months ahead of the memory that mentions it ("starts in March"),
 * and the older side of a pair, the one settling invalidates, is the one recorded first. Used for the neighbour order, a/b, the prompt, the record and the settle rule.
 */
export const recordedAt = (fact) => timeOf(fact.mentioned_at) ?? timeOf(fact.created_at) ?? timeOf(fact.date);

export const CONFLICT_CLASSES = Object.freeze(["stale_state", "superseded", "detail_mismatch", "real_conflict", "different_context", "intent_decision"]);
/** The two classes the cleanup settles by itself when dates and text say so. */
const SETTLED_BY_CLEANUP = new Set(["stale_state", "superseded"]);
const TOPIC_PRIORITY = { behaviour: 0, money_dates: 1, other: 2 };

export const CONFLICT_LIMITS = Object.freeze({
  callsPerRun: 30,
  pairsPerCall: 8,
  /** The older neighbours kept for each memory. */
  neighborsPerMemory: 4,
  settlePerRun: 100,
  /** The first run on an archive (no record file yet) settles this many at most, so what it did can be read before the rest follows. */
  firstRunSettleLimit: 20,
  /** The overlap score (`planConflictPairs`, or `scorePair` for a pair the merge step brought in) a pair needs before the cleanup may settle it by itself: stricter than a candidate's (0.6 with one shared entity), so two memories that only share a topic are never settled. */
  settleMinScore: 0.9,
  /** The words a quote of the newer memory needs to count as the span that states the change. */
  minQuoteWords: 3,
  maxQuoteChars: 300,
  /** The shortest word that counts as a term two quotes share. */
  minTermChars: 4,
  maxTextChars: 2000,
  modelTimeoutMs: 120_000,
  /** The wording two memories sharing one rare entity must also share to be a candidate pair (a contradiction rewords little less than a repeat). */
  minWordsWithEntity: 0.1,
  minWordsAlone: 0.4,
  /** Passed on to the shared candidate search of `consolidate.mjs`. */
  commonEntityShare: 0.05,
  commonEntityMin: 20,
  maxPosting: 30,
});

/** The key of a pair, the same whichever side is named first. */
export const pairKey = (x, y) => createHash("sha256").update([String(x), String(y)].sort().join("|")).digest("hex").slice(0, 16);

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Find

function conflictScore(a, b, rare, limits) {
  let sharedRare = 0;
  for (const e of a.entities) if (rare.has(e) && b.entities.includes(e)) sharedRare += 1;
  let shared = 0;
  for (const w of a.words) if (b.words.has(w)) shared += 1;
  const words = a.words.size === 0 || b.words.size === 0 ? 0 : shared / (a.words.size + b.words.size - shared);
  if (sharedRare >= 2) return 1 + words;
  if (sharedRare === 1 && words >= limits.minWordsWithEntity) return 0.5 + words;
  if (words >= limits.minWordsAlone) return words;
  return 0;
}

/**
 * The pairs worth showing the model, newest first: each memory with its `neighborsPerMemory` strongest older neighbours, whatever the tags of either.
 * Pure: the tests call it on rows, the run on what Hindsight listed.
 *
 * @param {Array<{ id: string, text: string, fact_type: string, entities?: string|string[], date?: string, mentioned_at?: string }>} facts
 * @param {object} [options]
 * @param {Iterable<string>} [options.judged] - pair keys already judged, left out once the neighbours are chosen.
 * @param {number} [options.limit] - at most this many pairs are returned (`total` says how many there were).
 * @returns {{ pairs: Array<{ a: string, b: string, score: number }>, total: number }} `a` is the older memory of a pair, `b` the newer.
 */
export function planConflictPairs(facts, { judged = [], limit = Infinity, limits = CONFLICT_LIMITS } = {}) {
  const done = judged instanceof Set ? judged : new Set(judged);
  const rows = [];
  const seen = new Set();
  for (const fact of facts) {
    if ((fact.fact_type !== "world" && fact.fact_type !== "experience") || seen.has(fact.id)) continue;
    seen.add(fact.id);
    rows.push({ id: fact.id, norm: normalizeFact(fact.text), entities: entitiesOf(fact), words: wordsOf(fact.text), seen: recordedAt(fact) ?? 0 });
  }
  const { rare, shared } = candidatePairs(rows, limits);
  /** newer id -> its candidate older neighbours */
  const byNewer = new Map();
  for (const [pair, count] of shared) {
    if (count < 3) continue;
    const x = rows[Math.floor(pair / rows.length)];
    const y = rows[pair % rows.length];
    if (x.norm === y.norm) continue; // a repeat is the merge step's, not a contradiction
    const xNewer = x.seen !== y.seen ? x.seen > y.seen : x.id > y.id;
    const [newer, older] = xNewer ? [x, y] : [y, x];
    const score = conflictScore(older, newer, rare, limits);
    if (score <= 0) continue;
    if (!byNewer.has(newer.id)) byNewer.set(newer.id, { seen: newer.seen, list: [] });
    byNewer.get(newer.id).list.push({ a: older.id, b: newer.id, score });
  }
  const out = [];
  for (const { seen: newerSeen, list } of byNewer.values()) {
    list.sort((p, q) => q.score - p.score || p.a.localeCompare(q.a));
    // The neighbours are chosen before the judged pairs are left out, so a memory is compared with the same few however many runs it takes.
    for (const pair of list.slice(0, limits.neighborsPerMemory)) if (!done.has(pairKey(pair.a, pair.b))) out.push({ ...pair, newerSeen });
  }
  out.sort((p, q) => q.newerSeen - p.newerSeen || q.score - p.score || p.b.localeCompare(q.b) || p.a.localeCompare(q.a));
  return { pairs: out.slice(0, limit).map(({ a, b, score }) => ({ a, b, score })), total: out.length };
}

/** `planConflictPairs` in a worker thread (`conflict-worker.mjs`): on a large archive it is seconds of CPU, which the gate's event loop must not spend. */
export function planConflictPairsOffThread(facts, { judged = [], limit = Infinity, limits = CONFLICT_LIMITS } = {}) {
  const slim = facts.map(({ id, text, fact_type, entities, date, mentioned_at }) => ({ id, text, fact_type, entities, date, mentioned_at }));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./conflict-worker.mjs", import.meta.url), { workerData: { facts: slim, judged: [...judged], limit: Number.isFinite(limit) ? limit : null, limits: { ...limits } } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => (code === 0 ? null : reject(new Error(`the conflict worker stopped with code ${code}`))));
  });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Classify

export const CONFLICT_TOOL = Object.freeze({
  name: "record_conflict_verdicts",
  description: "One verdict per pair of memories: `no_conflict` (the default) or the class of the contradiction.",
  input_schema: {
    type: "object",
    properties: {
      verdicts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            pair: { type: "string", description: "The label of the pair, such as P1." },
            olderId: { type: "string", description: "The id in brackets after A in this pair, copied exactly." },
            newerId: { type: "string", description: "The id in brackets after B in this pair, copied exactly." },
            class: { type: "string", enum: ["no_conflict", ...CONFLICT_CLASSES], description: "no_conflict unless a reader acting on the wrong memory would act wrongly." },
            sameSubject: { type: "boolean", description: "True only when both memories are about the same thing and the same attribute of it (one trial's end date, one setting, one plan), not merely the same topic." },
            bothCanHold: { type: "boolean", description: "True when both can be true at once as written, so a reader acting on either would not act wrongly." },
            newerReplaces: { type: "boolean", description: "True when the later memory states that the earlier one no longer holds, or reports a later state of the same attribute." },
            clearFromText: { type: "boolean", description: "True when the text itself, not a guess, shows that the earlier memory is out of date." },
            attribute: { type: "string", description: "What both memories state a value of, in a few words, such as \"CI run duration\" or \"import status\". Empty when they do not state a value of one attribute." },
            replacingQuote: { type: "string", description: "Only for stale_state and superseded: a span of B, copied word for word, that itself says the state in A no longer holds (\"has gone from ... to\", \"now\", \"fully imported\", \"no longer\", \"wants to review before\"). At least three words. Empty when B does not say so itself: then nothing is settled." },
            topic: { type: "string", enum: Object.keys(TOPIC_PRIORITY), description: "behaviour: a rule, a preference, a decision, what to ask or not to ask; money_dates: an amount, a price, a deadline, a date; other." },
            reason: { type: "string", description: "In one sentence, what cannot hold at once." },
            rewrite: { type: "string", description: "Only for different_context: one memory that states both, each with the time or the subject it holds for." },
          },
          required: ["pair", "olderId", "newerId", "class", "sameSubject", "bothCanHold", "newerReplaces", "clearFromText", "attribute", "replacingQuote"],
        },
      },
    },
    required: ["verdicts"],
  },
});

const CONFLICT_SYSTEM = [
  "You review pairs of memories kept by a personal assistant. In each pair A is the memory recorded first and B the one recorded later. Decide whether a reader who acts on one of them would act wrongly because the other says something else.",
  "The default is no_conflict. Choose it whenever both can be true at once and a reader acting on either would not act wrongly. That is the case when the two describe different dates, periods, items, people or subsets (a list of shifts for one month and another for a different month, two rows of different things),",
  "when one records an intention, a plan or an idea and the other the event that prompted it or a related fact, when one is a decision or a rule and the other a measurement, an action or an example of it, when one restates or only adds detail to the other, or when they only share a topic.",
  "Only when a reader could be misled pick one of these classes:",
  "stale_state (A recorded a state that was true when it was recorded and B shows it changed, such as a channel disconnected and later reconnected, a stopped piece of work that restarted);",
  "superseded (B is a newer decision, setting, plan or fact that replaces A on the same point);",
  "detail_mismatch (the same attribute of the same thing has two different values, such as the end date of one trial, one price or one name, and the text does not say which is right);",
  "real_conflict (the statements cannot both hold and nothing says which is right);",
  "different_context (they look contradictory and a reader could plausibly apply one where the other holds, but each is true under its own time, person, place or condition);",
  "intent_decision (they disagree about the same point, one as an intention, a plan or an idea and the other as what was decided).",
  "Your reason must agree with your class: if it says that both hold together, that there is no real clash, or that they describe different things, the class is no_conflict. When in doubt, choose no_conflict.",
  "Also answer four facts for every pair, each true or false: sameSubject (the same thing and the same attribute of it, not merely the same topic or product); bothCanHold (both can be true at once as written);",
  "newerReplaces (B states that A no longer holds, or reports a later state of the same attribute); clearFromText (the text itself, not a guess, shows that A is out of date). Answer false when unsure.",
  "Also name the attribute: what both memories state a value of, in a few words (\"CI run duration\", \"import status\"). Two memories that state values of different attributes are not about the same subject.",
  "For stale_state and superseded also give replacingQuote: a span of B copied word for word, at least three words, in which B itself says that the state in A no longer holds or has changed (\"has gone from 35 to 10 minutes\", \"fully imported\", \"no longer\", \"wants to review before publishing\"). A later date, a related topic or a quote that only restates the subject is not such a span. If B does not say it itself, leave replacingQuote empty: the pair is then asked to the person and never settled.",
  "A decision, a preference or a rule of the person, and a fact about what a tool can or cannot do, both hold: a capability does not become stale because the person decided to live with it (\"the calendar follows the visitor's browser language, no parameter forces it\" and \"the owner decided the calendar may stay in the browser language\" are both true). The same goes for a note on how a setting is pinned and a later note on how to work with that setting, and for a goal or status at the start of a period and the totals at its end: both are true of their own moment. Choose no_conflict or detail_mismatch for these, never stale_state or superseded.",
  `Answer only by calling ${CONFLICT_TOOL.name}, with one verdict for every pair, each carrying its label and the ids of its A and B copied exactly: a verdict whose ids are not the pair's is discarded.`,
].join(" ");

export const CONFIRM_TOOL = Object.freeze({
  name: "confirm_replacement",
  description: "For one pair: the span of A that states the old value of the attribute and the span of B that states its new value, each copied word for word.",
  input_schema: {
    type: "object",
    properties: {
      oldQuote: { type: "string", description: "A span of A, copied word for word, at least three words, that states the OLD value of the attribute. Empty when A does not state a value of that attribute at all." },
      newQuote: { type: "string", description: "A span of B, copied word for word, at least three words, that states the NEW value of the same attribute. Empty when B does not." },
    },
    required: ["oldQuote", "newQuote"],
  },
});

const CONFIRM_SYSTEM = [
  "A cleanup is about to invalidate memory A because memory B, recorded later, is said to replace it on one attribute. Check it. You see one pair and the attribute.",
  "Give oldQuote: a span of A, copied word for word (at least three words), that states the old value of that attribute. Give newQuote: a span of B, copied word for word (at least three words), that states the new value of the same attribute.",
  "Only copy: never paraphrase, translate or join two places. If A says nothing about that attribute (it states other facts about the same thing), or B does not state a value of it, leave that quote empty. An empty quote means nothing is invalidated.",
  `Answer only by calling ${CONFIRM_TOOL.name}.`,
].join(" ");

/** The request of the confirm pass: one pair, with the attribute the first verdict named. */
export function confirmRequest(a, b, attribute) {
  return { system: CONFIRM_SYSTEM, messages: [{ role: "user", content: `Attribute: ${attribute}\n\n${line("A", a)}\n${line("B", b)}` }], tools: [CONFIRM_TOOL], toolChoice: CONFIRM_TOOL.name, maxTokens: 1000 };
}

/** Words too common to tie two quotes together. */
const STOP = new Set(["with", "that", "this", "from", "have", "been", "will", "were", "their", "which", "about", "into", "than", "then", "when", "also", "dopo", "della", "delle", "degli", "dello", "nella", "nelle", "sono", "come", "alla", "alle", "anche", "perch", "stato", "status", "state", "quando", "prima"]);
const termsOf = (quote) => new Set(squash(quote).split(/[^\p{L}\p{N}_-]+/u).filter((w) => (w.length >= CONFLICT_LIMITS.minTermChars || /\d/.test(w)) && !STOP.has(w)));

/**
 * What the confirm pass said, checked: each quote is in its own memory and not in the other, has enough words, and the two quotes share at least one
 * term (`sharedTerms`), so they are about one thing. `sharedEntities` lists the rare entities the memories share, for the dry run's report.
 */
export function checkConfirmation(older, newer, input, { rare = new Set(), limits = CONFLICT_LIMITS } = {}) {
  const oldQuote = typeof input?.oldQuote === "string" ? input.oldQuote.replace(/\s+/g, " ").trim().slice(0, 600) : "";
  const newQuote = typeof input?.newQuote === "string" ? input.newQuote.replace(/\s+/g, " ").trim().slice(0, 600) : "";
  const oldFound = quoteFoundIn(oldQuote, older.text, newer.text, limits);
  const newFound = quoteFoundIn(newQuote, newer.text, older.text, limits);
  const have = new Set(entitiesOf(newer));
  const sharedEntities = entitiesOf(older).filter((e) => rare.has(e) && have.has(e));
  const newTerms = termsOf(newQuote);
  const sharedTerms = [...termsOf(oldQuote)].filter((w) => newTerms.has(w));
  return { oldQuote, newQuote, oldFound, newFound, sharedTerms, sharedEntities, ok: oldFound && newFound && sharedTerms.length > 0 };
}

export const CONTRADICTION_TOOL = Object.freeze({
  name: "confirm_contradiction",
  description: "For one pair of texts: the span of A and the span of B that state different values of the same attribute, each copied word for word.",
  input_schema: {
    type: "object",
    properties: {
      attribute: { type: "string", description: "The ONE measure both texts state a value of, in a few words (\"licence price\", \"sprint end date\", \"ticket status\"). Empty when they state values of different measures." },
      valueA: { type: "string", description: "The short value A gives for the attribute (a date, a number, a name, yes or no, a state word), as it is written in quoteA. Empty when A gives none." },
      valueB: { type: "string", description: "The short value B gives for the same attribute, as it is written in quoteB. Empty when B gives none." },
      quoteA: { type: "string", description: "A span of A, copied word for word, at least three words, that states valueA. Empty when A states no value of an attribute B also states a value of." },
      quoteB: { type: "string", description: "A span of B, copied word for word, at least three words, that states valueB, a DIFFERENT value of the same attribute. Empty when B does not." },
    },
    required: ["attribute", "valueA", "valueB", "quoteA", "quoteB"],
  },
});

const CONTRADICTION_SYSTEM = [
  "A cleanup is about to ask a person whether two texts contradict each other. Check it first. You see one pair: A and B are two memories, or a memory and a passage of a rule or a skill.",
  "They contradict only when both state a value of the SAME attribute of the SAME thing and the two values differ, so a reader acting on A and a reader acting on B would act differently and both cannot be true at once.",
  "Name the attribute: ONE measure that both texts state a value of (a price, an end date, a status, a count of minutes). Two different measures are not a contradiction (a duration per queue and a duration per test run, a goal and a total, a plan and an outcome): then leave everything empty.",
  "Give valueA and valueB: the short value each text gives for the attribute (a date, a number, a name, yes or no, a state word), written as in its quote, never a sentence or the verb around it. If the two values are the same value worded differently (\"bound to\" and \"pinned to\" the same account, the same dates written two ways, \"expires after inactivity\" and \"logs out after 30 minutes of inactivity\"), they are the same: leave everything empty.",
  "Give quoteA: a span of A, copied word for word (at least three words), that states valueA, and quoteB: a span of B, copied word for word (at least three words), that states valueB.",
  "Only copy: never paraphrase, translate or join two places. A span that occurs in both texts is not a quote of either.",
  "Leave both quotes empty when the two texts say the same thing, when they state values of different attributes or about different things (a list of repositories and a note on where boards live, a cadence and a signature format), when one only mentions, applies or decides about what the other states, or when both can be true at once. An empty quote means no question is asked.",
  `Answer only by calling ${CONTRADICTION_TOOL.name}.`,
].join(" ");

/** The request of the contradiction check: one pair, each side already written as a line (`line` for a memory). */
export function contradictionRequest(lineA, lineB) {
  return { system: CONTRADICTION_SYSTEM, messages: [{ role: "user", content: `${lineA}\n${lineB}` }], tools: [CONTRADICTION_TOOL], toolChoice: CONTRADICTION_TOOL.name, maxTokens: 1000 };
}

const MONTHS = new Map(Object.entries({
  jan: 1, january: 1, gen: 1, gennaio: 1, feb: 2, february: 2, febbraio: 2, mar: 3, march: 3, marzo: 3, apr: 4, april: 4, aprile: 4, may: 5, mag: 5, maggio: 5,
  jun: 6, june: 6, giu: 6, giugno: 6, jul: 7, july: 7, lug: 7, luglio: 7, aug: 8, august: 8, ago: 8, agosto: 8, sep: 9, sept: 9, september: 9, set: 9, settembre: 9,
  oct: 10, october: 10, ott: 10, ottobre: 10, nov: 11, november: 11, novembre: 11, dec: 12, december: 12, dic: 12, dicembre: 12,
}));

/** A text as it is compared: case, accents, whitespace and punctuation aside, a decimal comma a point. */
const normalised = (text) => String(text ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/(\d),(\d)/g, "$1.$2").replace(/[^\p{L}\p{N}.]+/gu, " ").replace(/\.+(?=\s|$)/g, "").replace(/(^|\s)\.+/g, "$1").replace(/\s+/g, " ").trim();

/**
 * What a value is compared by: its normalised text, and for a value with digits (a number, a date) only its numbers, month names read as numbers, so "24 Nov to 11 Dec" and "24/11 - 11/12"
 * are one value. Empty when the value says nothing.
 */
export function valueKey(value) {
  const text = normalised(value);
  if (!/\d/.test(text)) return text;
  return text.split(" ").map((word) => (MONTHS.has(word) ? String(MONTHS.get(word)) : word)).filter((word) => /\d/.test(word)).join(" ");
}

/**
 * What the contradiction check said, checked by the same code as the settle rule's confirm pass (`checkConfirmation`): each quote is in its own text and not in the other,
 * has enough words, and the two quotes share at least one term, so they are about one thing. Then the values: the attribute names one measure, each value (`valueA`, `valueB`)
 * is in its own quote, and the two differ once normalised (`valueKey`), so the same value worded two ways, or two measures, never pass. `ok` is the proof: only a pair with it is a question for the person.
 */
export function checkContradiction(textA, textB, input) {
  const checked = checkConfirmation({ text: textA }, { text: textB }, { oldQuote: input?.quoteA, newQuote: input?.quoteB });
  const clean = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const attribute = clean(input?.attribute, 200);
  const valueA = clean(input?.valueA, 120);
  const valueB = clean(input?.valueB, 120);
  const inQuote = (value, quote) => valueKey(value) !== "" && normalised(quote).includes(normalised(value));
  const valuesOk = attribute !== "" && inQuote(valueA, checked.oldQuote) && inQuote(valueB, checked.newQuote) && valueKey(valueA) !== valueKey(valueB);
  return { attribute, valueA, valueB, quoteA: checked.oldQuote, quoteB: checked.newQuote, foundA: checked.oldFound, foundB: checked.newFound, sharedTerms: checked.sharedTerms, ok: checked.ok && valuesOk };
}

/**
 * The single-pair check every open question must pass (a memory pair or a memory and a passage): one model call, its quotes checked in code. Throws when the model did not answer
 * (a call that failed, a cut answer, no tool call), so a caller never takes a failed call for "not a contradiction".
 */
export async function proveContradiction({ callModel, lineA, lineB, textA, textB, timeoutMs }) {
  const answer = await callModel({ ...contradictionRequest(lineA, lineB), timeoutMs });
  const input = toolInput(answer, CONTRADICTION_TOOL.name);
  if (!input) throw new Error("the contradiction check got no answer from the model");
  return checkContradiction(textA, textB, input);
}

const dayOf = (fact) => (recordedAt(fact) === null ? "" : new Date(recordedAt(fact)).toISOString().slice(0, 10));
/** One memory as a line of a prompt: the side, its id, its kind, the day it was recorded, its tags and its text. */
export const line = (tag, fact) => `${tag} [${fact.id}] (${fact.fact_type}${dayOf(fact) ? `, recorded ${dayOf(fact)}` : ""}${(fact.tags ?? []).length > 0 ? `, tags: ${fact.tags.join(" ")}` : ""}) ${String(fact.text).replace(/\s+/g, " ").trim()}`;

/** The request for one batch of pairs: `[{ label, a, b }]` with the facts themselves, the older first. */
export function conflictRequest(pairs) {
  const body = pairs.map((p) => `${p.label}\n${line("A", p.a)}\n${line("B", p.b)}`).join("\n\n");
  return { system: CONFLICT_SYSTEM, messages: [{ role: "user", content: `Pairs:\n\n${body}` }], tools: [CONFLICT_TOOL], toolChoice: CONFLICT_TOOL.name, maxTokens: 4000 };
}

const squash = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Whether `quote` is a span of the newer memory itself that can show a change: at least `minQuoteWords` words, no longer than `maxQuoteChars`, found in
 * `newerText` (whitespace and case ignored, a quote mark or an ellipsis around it ignored) and not also in `olderText`, so a phrase the two memories share
 * says nothing about a change.
 */
export function quoteFoundIn(quote, newerText, olderText = "", limits = CONFLICT_LIMITS) {
  const needle = squash(quote).replace(/^[\s"'`“”‘’«»…。.]+|[\s"'`“”‘’«»…。.]+$/gu, "");
  if (!needle || needle.length > limits.maxQuoteChars) return false;
  if (needle.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w)).length < limits.minQuoteWords) return false;
  return squash(newerText).includes(needle) && !squash(olderText).includes(needle);
}

/**
 * The verdicts of a model's answer, by pair label: only those the code keeps as contradictions. A verdict the model made `no_conflict`, one about two
 * different subjects (`sameSubject` not true), and one whose two memories can both hold (`bothCanHold` not false) are no conflict whatever class the model
 * wrote (`different_context` included: a pair that is true under its own context can both hold): it is the structured facts that decide, not the class or the reason. Each kept verdict also carries the
 * model's `attribute` and `replacingQuote` and `quoteFound`, the code's own check that the quote is in the newer memory (`pairs` carry `a` and `b`). `null` when the answer is no list
 * of verdicts at all (prose, a cut answer): then nothing of the batch is judged. A verdict is also dropped when the ids it echoes (`olderId`, `newerId`)
 * are not those of the pair its label names: the answer is then out of order, and a pair is never judged on another pair's facts. The labels of those
 * verdicts come back in `misaligned`.
 *
 * @returns {{ verdicts: Map<string, object>, misaligned: Set<string> } | null}
 */
export function checkVerdicts(pairs, input) {
  if (!Array.isArray(input?.verdicts)) return null;
  const labels = new Set(pairs.map((p) => p.label));
  const out = new Map();
  const misaligned = new Set();
  for (const v of input.verdicts) {
    const label = String(v?.pair ?? "");
    if (!labels.has(label) || out.has(label) || !CONFLICT_CLASSES.includes(v?.class)) continue;
    const pair = pairs.find((p) => p.label === label);
    if (v.olderId !== pair.a?.id || v.newerId !== pair.b?.id) {
      misaligned.add(label);
      continue;
    }
    const signals = { sameSubject: v.sameSubject === true, bothCanHold: v.bothCanHold !== false, newerReplaces: v.newerReplaces === true, clearFromText: v.clearFromText === true };
    if (!signals.sameSubject || signals.bothCanHold) continue;
    out.set(label, {
      class: v.class,
      attribute: typeof v.attribute === "string" ? v.attribute.replace(/\s+/g, " ").trim().slice(0, 200) : "",
      replacingQuote: typeof v.replacingQuote === "string" ? v.replacingQuote.replace(/\s+/g, " ").trim().slice(0, 600) : "",
      quoteFound: typeof v.replacingQuote === "string" && quoteFoundIn(v.replacingQuote, pair.b?.text, pair.a?.text),
      signals,
      priority: Math.min(TOPIC_PRIORITY[v.topic] ?? 2, v.class === "intent_decision" ? 0 : 2),
      reason: typeof v.reason === "string" ? v.reason.trim().slice(0, 1000) : "",
      rewrite: v.class === "different_context" && typeof v.rewrite === "string" && v.rewrite.trim() ? v.rewrite.trim().slice(0, 2000) : null,
    });
  }
  return { verdicts: out, misaligned };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Where it lives

const safe = (bank) => encodeURIComponent(bank);
const emptyData = (bank) => ({ version: 1, bank, updatedAt: null, records: {}, confirmed: {}, confirmedDocuments: {} });

/**
 * The conflict records of each archive under `dir`: `<bank>.json` (the records, and what the person confirmed) and `<bank>.judged.json` (the keys of
 * every pair judged, which only the run reads). Every change goes through `update`, a synchronous read-change-write, so a run and an answer made
 * meanwhile in the same process never overwrite each other. A file that is missing or does not parse is an archive without conflicts.
 */
export function createConflictStore(dir) {
  const readJson = (name) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return null;
    }
  };
  const writeJson = (name, value) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${name}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    renameSync(tmp, join(dir, name));
  };
  const read = (bank) => {
    const file = readJson(`${safe(bank)}.json`);
    return file?.version === 1 && typeof file.records === "object" ? { ...emptyData(bank), ...file } : emptyData(bank);
  };
  return {
    dir,
    /** Whether the archive has a record file yet: false before the first run that found a conflict. */
    exists(bank) {
      return readJson(`${safe(bank)}.json`) !== null;
    },
    /** The whole file of an archive (a fresh object each time). */
    read,
    /** Runs `change(data)` on the archive's data and writes it; returns what `change` returns. */
    update(bank, change, when = new Date()) {
      const data = read(bank);
      const result = change(data);
      data.updatedAt = when.toISOString();
      writeJson(`${safe(bank)}.json`, data);
      return result;
    },
    judged(bank) {
      const keys = readJson(`${safe(bank)}.judged.json`);
      return new Set(Array.isArray(keys) ? keys : []);
    },
    markJudged(bank, keys) {
      const all = this.judged(bank);
      for (const key of keys) all.add(key);
      writeJson(`${safe(bank)}.judged.json`, [...all]);
    },
  };
}

/** Whether an app outside Vera saved the memory: its claim, never a reason to settle or rewrite what the person holds. */
export const appSaved = (memory) => (memory?.tags ?? []).some((tag) => tag.startsWith("app:"));

/** Whether the person confirmed a listed fact: by its id, or by the document a confirmed answer was stored under. */
export function confirmedChecker(store, bank) {
  const { confirmed, confirmedDocuments } = store.read(bank);
  return (fact) => Boolean(fact && (confirmed[fact.id] || (fact.document_id && confirmedDocuments[fact.document_id]) || fact.metadata?.confirmed_by_person));
}

/** Marks a memory as confirmed by the person: no cleanup or merge invalidates or merges it from now on. */
export function confirmMemory(store, bank, id, { by = null, now = Date.now } = {}) {
  store.update(bank, (data) => {
    data.confirmed[id] ??= { at: new Date(now()).toISOString(), by };
  }, new Date(now()));
}

const snapshot = (fact, limits) => ({ id: fact.id, text: String(fact.text ?? "").slice(0, limits.maxTextChars), type: fact.fact_type, date: recordedAt(fact) === null ? null : new Date(recordedAt(fact)).toISOString(), tags: [...(fact.tags ?? [])] });

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The run

/**
 * The conflict step over one bank's listed facts: find, classify, record, settle. Returns the counts it adds to the run's report, the ids it
 * invalidated and the failures; a dry run asks the model the same questions, writes nothing and returns what it would record in `proposals`.
 *
 * @param {object} args
 * @param {(method: string, path: string, options?: object) => Promise<any>} args.call - the bank's REST client.
 * @param {(request: object) => Promise<{ content: object[], stopReason: string|null }>} args.callModel - the memory model.
 * @param {object[]} args.facts - the bank's valid world and experience facts, as listed.
 * @param {ReturnType<typeof createConflictStore>} args.store
 * @param {string} args.bank
 * @param {Array<{ ids: string[], reason?: string }>} [args.seeds] - groups the merge step found contradicting each other: judged before any other pair.
 * @param {(fact: object) => boolean} [args.isConfirmed]
 */
export async function findConflicts({ call, callModel, facts, store, bank, seeds = [], isConfirmed = () => false, dryRun = false, now = Date.now, limits = CONFLICT_LIMITS, log = () => {} }) {
  const live = [...new Map(facts.filter((f) => f.fact_type === "world" || f.fact_type === "experience").map((f) => [f.id, f])).values()];
  const byId = new Map(live.map((f) => [f.id, f]));
  const counts = { conflictsFound: 0, conflictsSettled: 0, conflictPairsJudged: 0, conflictModelCalls: 0, conflictPairsPending: 0, conflictVerdictsMisaligned: 0, conflictConfirmCalls: 0, conflictProofCalls: 0, conflictsUnproven: 0 };
  const proposals = [];
  /** Pairs the verdict called a contradiction and the proof refused: judged, never a question. A dry run lists them. */
  const unproven = [];
  const failures = [];
  const gone = new Set();
  const stamp = () => new Date(now());
  const firstRun = !store.exists(bank);
  const settleCap = firstRun ? limits.firstRunSettleLimit : limits.settlePerRun;

  // A side invalidated or merged since the record was made: nothing left to ask. A question about a rule or a skill has one memory only (`a`); the other side is a text of the library.
  const goneSides = (record) => record.state === "open" && (!byId.has(record.a.id) || (kindOf(record) === "memory" && !byId.has(record.b.id)));
  if (!dryRun && Object.values(store.read(bank).records).some(goneSides)) {
    store.update(bank, (data) => {
      for (const record of Object.values(data.records)) {
        if (goneSides(record)) {
          record.state = "settled";
          record.settled = { gone: true, at: stamp().toISOString() };
          record.updatedAt = stamp().toISOString();
        }
      }
    }, stamp());
  }

  const judged = store.judged(bank);
  const cap = limits.callsPerRun * limits.pairsPerCall;
  const wanted = new Map();
  // A pair the merge step brought in has no scan score: it gets the real overlap of its two texts, like any other pair, and settles only above the floor.
  const rows = new Map(live.map((f) => [f.id, { entities: entitiesOf(f), words: wordsOf(f.text) }]));
  const rare = rareEntities([...rows.values()], limits);
  const scorePair = (x, y) => conflictScore(rows.get(x), rows.get(y), rare, limits);
  for (const seed of seeds) {
    const ids = [...new Set(seed.ids)].filter((id) => byId.has(id)).sort((x, y) => (recordedAt(byId.get(x)) ?? 0) - (recordedAt(byId.get(y)) ?? 0) || x.localeCompare(y));
    for (let i = 1; i < ids.length; i += 1) {
      const key = pairKey(ids[i - 1], ids[i]);
      if (!judged.has(key) && !wanted.has(key)) wanted.set(key, { a: ids[i - 1], b: ids[i], source: "merge", score: scorePair(ids[i - 1], ids[i]) });
    }
  }
  const scanned = await planConflictPairsOffThread(live, { judged, limit: cap, limits });
  for (const pair of scanned.pairs) {
    const key = pairKey(pair.a, pair.b);
    if (!wanted.has(key)) wanted.set(key, { a: pair.a, b: pair.b, source: "scan", score: pair.score });
  }
  // `a` is always the memory recorded first, whatever order the listing or a merge group gave: the settle rule invalidates `a`.
  const queue = [...wanted.entries()].slice(0, cap).map(([key, p]) => {
    const [x, y] = [byId.get(p.a), byId.get(p.b)];
    const swap = (recordedAt(x) ?? 0) > (recordedAt(y) ?? 0) || ((recordedAt(x) ?? 0) === (recordedAt(y) ?? 0) && p.a > p.b);
    return [key, swap ? { ...p, a: p.b, b: p.a } : p];
  });
  counts.conflictPairsPending = Math.max(0, wanted.size + (scanned.total - scanned.pairs.length) - queue.length);

  for (let i = 0; i < queue.length; i += limits.pairsPerCall) {
    const batch = queue.slice(i, i + limits.pairsPerCall).map(([key, p], n) => ({ key, label: `P${n + 1}`, source: p.source, score: p.score, a: byId.get(p.a), b: byId.get(p.b) }));
    let answer;
    try {
      counts.conflictModelCalls += 1;
      answer = await callModel({ ...conflictRequest(batch), timeoutMs: limits.modelTimeoutMs });
    } catch (err) {
      failures.push(`model: ${err.message}`);
      continue;
    }
    const checked = checkVerdicts(batch, toolInput(answer, CONFLICT_TOOL.name));
    if (!checked) continue;
    const { verdicts, misaligned } = checked;
    counts.conflictVerdictsMisaligned += misaligned.size;
    const records = [];
    for (const pair of batch) {
      const verdict = verdicts.get(pair.label);
      if (!verdict) continue;
      const seenA = recordedAt(pair.a);
      const seenB = recordedAt(pair.b);
      const at = stamp().toISOString();
      records.push({
        id: pair.key,
        a: snapshot(pair.a, limits),
        b: snapshot(pair.b, limits),
        class: verdict.class,
        reason: verdict.reason,
        priority: verdict.priority,
        state: "open",
        source: pair.source,
        // The cleanup may settle it by itself only when every one of these holds: a stale or superseded class, the same subject and a named attribute, the newer replacing the older, clear from the text, not both holding, a quote of the newer memory that the code found there, a confirm pass whose two quotes the code found in their own memories, dates on both that put the older first, and an overlap score (real, for a pair of the merge step too) above the settle threshold.
        score: Math.round(pair.score * 1000) / 1000,
        signals: verdict.signals,
        attribute: verdict.attribute,
        replacingQuote: verdict.replacingQuote,
        quoteFound: verdict.quoteFound,
        eligible: SETTLED_BY_CLEANUP.has(verdict.class) && verdict.signals.sameSubject && verdict.signals.newerReplaces && verdict.signals.clearFromText && !verdict.signals.bothCanHold
          && verdict.attribute !== "" && verdict.quoteFound
          && seenA !== null && seenB !== null && seenB > seenA && pair.score >= limits.settleMinScore
          && !appSaved(pair.b),
        ...(verdict.rewrite ? { proposedRewrite: verdict.rewrite } : {}),
        createdAt: at,
        updatedAt: at,
      });
    }
    // The proof, for every pair that passed the verdict whatever its class or source: one model call for that pair alone, two verbatim quotes the code finds, one in each memory and in
    // neither both, that state different values of one attribute. A pair without it is judged and never asked to the person. A call that failed leaves the pair unjudged: it is asked again next run.
    const proven = [];
    const unanswered = new Set();
    for (const record of records) {
      const pair = batch.find((p) => p.key === record.id);
      try {
        counts.conflictProofCalls += 1;
        record.proof = { ...(await proveContradiction({ callModel, lineA: line("A", pair.a), lineB: line("B", pair.b), textA: pair.a.text, textB: pair.b.text, timeoutMs: limits.modelTimeoutMs })), at: record.createdAt };
      } catch (err) {
        failures.push(`model: ${err.message}`);
        unanswered.add(pair.label);
        continue;
      }
      if (record.proof.ok) proven.push(record);
      else {
        counts.conflictsUnproven += 1;
        unproven.push(record);
      }
    }
    records.length = 0;
    records.push(...proven);
    // The confirm pass: what still looks settleable is asked once more, that pair alone, for the quotes of both memories.
    for (const record of records) {
      if (!record.eligible) continue;
      const pair = batch.find((p) => p.key === record.id);
      try {
        counts.conflictConfirmCalls += 1;
        const confirmed = await callModel({ ...confirmRequest(pair.a, pair.b, record.attribute), timeoutMs: limits.modelTimeoutMs });
        record.confirm = checkConfirmation(pair.a, pair.b, toolInput(confirmed, CONFIRM_TOOL.name), { rare, limits });
      } catch (err) {
        failures.push(`model: ${err.message}`);
        record.confirm = null;
      }
      record.eligible = record.confirm?.ok === true;
    }
    // The model saw every pair of an answered batch: one it gave no class (a `none`, or no verdict at all) is not asked again, except a pair whose only verdict was misaligned: its answer is lost, so it is asked again.
    const answered = batch.filter((p) => (verdicts.has(p.label) || !misaligned.has(p.label)) && !unanswered.has(p.label));
    counts.conflictPairsJudged += answered.length;
    if (dryRun) {
      proposals.push(...records);
      continue;
    }
    store.update(bank, (data) => {
      for (const record of records) {
        if (!data.records[record.id]) {
          data.records[record.id] = record;
          counts.conflictsFound += 1;
        }
      }
    }, stamp());
    store.markJudged(bank, answered.map((p) => p.key));
  }
  if (dryRun) {
    // What the real run would do with them: the same rule, the same cap, in the order it settles.
    let settling = 0;
    for (const p of proposals) {
      p.wouldSettle = p.eligible && !isConfirmed(byId.get(p.a.id)) && settling < settleCap;
      if (p.wouldSettle) settling += 1;
      p.wouldInvalidate = p.wouldSettle ? p.a.id : null;
    }
    return { counts, proposals, unproven, failures, invalidated: new Set(), firstRun, settleCap };
  }

  // Settle what the cleanup may settle: oldest records first, never a confirmed older side, at most `settlePerRun` a run.
  const invalidated = new Set();
  const eligible = Object.values(store.read(bank).records)
    .filter((r) => r.state === "open" && r.eligible && r.quoteFound === true && r.confirm?.ok === true && !r.undoneAt && !appSaved(r.b))
    .sort((p, q) => p.createdAt.localeCompare(q.createdAt));
  for (const record of eligible) {
    if (invalidated.size >= settleCap) break;
    const older = byId.get(record.a.id);
    const newer = byId.get(record.b.id);
    if (!older || !newer || isConfirmed(older) || gone.has(older.id) || gone.has(newer.id)) continue;
    const reason = `cleanup: ${record.class === "stale_state" ? "a stale state" : "superseded"} by ${newer.id} (${record.attribute}): ${record.reason} (older: "${record.confirm.oldQuote}"; newer: "${record.confirm.newQuote}")`.slice(0, 900);
    try {
      await call("PATCH", `/memories/${encodeURIComponent(older.id)}`, { body: { state: "invalidated", reason } });
    } catch (err) {
      if (err.status !== 404) failures.push(`invalidate ${older.id}: ${err.message}`);
      continue;
    }
    gone.add(older.id);
    invalidated.add(older.id);
    store.update(bank, (data) => {
      const r = data.records[record.id];
      r.state = "settled";
      r.settled = { invalidated: older.id, reason, at: stamp().toISOString() };
      r.updatedAt = stamp().toISOString();
    }, stamp());
    counts.conflictsSettled += 1;
    log({ level: "info", msg: "memory cleanup settled a contradiction", conflict: record.id, class: record.class });
  }
  return { counts, proposals, failures, invalidated };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// What the surfaces call

const httpError = (status, message) => Object.assign(new Error(message), { status });

/**
 * The open conflicts of an archive, what changes how voices act first (rules, preferences, decisions, what to ask), then money and dates, then
 * the rest; inside a group the ones the person put off (`later`) come last, then the newest memory first.
 */
export function listOpenConflicts(store, bank) {
  return Object.values(store.read(bank).records)
    .filter((r) => r.state === "open")
    .sort((p, q) => p.priority - q.priority || Number(Boolean(p.deferredAt)) - Number(Boolean(q.deferredAt)) || String(q.b.date ?? "").localeCompare(String(p.b.date ?? "")) || p.id.localeCompare(q.id));
}

/** What the cleanup settled by itself (and what the person answered) since `since` (an ISO time), newest first, for the "this week" list with an undo per item. */
export function listSettledConflicts(store, bank, { since = null } = {}) {
  return Object.values(store.read(bank).records)
    .filter((r) => (r.state === "settled" && r.settled?.invalidated) && (since === null || r.settled.at >= since))
    .sort((p, q) => q.settled.at.localeCompare(p.settled.at));
}

/**
 * What the re-check closed as not a contradiction (`conflict-recheck.mjs`) since `since` (an ISO time), newest first, for the same "this week" list with an undo per item. Never
 * part of `listSettledConflicts`, so no count of changes (the digest's, the tab's) includes them: a closed non-question tells nobody anything.
 */
export function listDismissedConflicts(store, bank, { since = null } = {}) {
  return Object.values(store.read(bank).records)
    .filter((r) => r.state === "dismissed" && (since === null || r.dismissed.at >= since))
    .sort((p, q) => q.dismissed.at.localeCompare(p.dismissed.at));
}

/**
 * Which of `memoryIds` belong to an open conflict: a map from the id to the ids of the open records that name it (absent when none does). The
 * memory gate marks a recall result with it, so a voice asks the person before it relies on that memory.
 *
 * @returns {Map<string, string[]>}
 */
export function isInOpenConflict(store, bank, memoryIds) {
  const wanted = new Set(memoryIds);
  const out = new Map();
  for (const record of Object.values(store.read(bank).records)) {
    // Only a pair of memories is marked in a recall: a memory that contradicts a rule or a skill is a question for the Maintenance tab and the rules page, not a reason for a voice to stop.
    if (record.state !== "open" || kindOf(record) !== "memory") continue;
    for (const id of [record.a.id, record.b.id]) {
      if (!wanted.has(id)) continue;
      if (!out.has(id)) out.set(id, []);
      out.get(id).push(record.id);
    }
  }
  return out;
}

/**
 * Puts back what the cleanup invalidated for a settled conflict. The record is open again, as a question, and the cleanup never settles it again. The memory a refused rule proposal
 * invalidated comes back and the record is closed: the proposal is decided and a person says what to do about the rule on the rules page.
 */
export async function undoSettled({ store, call, bank, id, by = null, now = Date.now }) {
  const record = store.read(bank).records[id];
  if (!record) throw httpError(404, "no such conflict");
  if (record.state === "dismissed") return reopenDismissed({ store, bank, record, by, now });
  if (record.state !== "settled" || !record.settled?.invalidated) throw httpError(409, "this conflict was not settled by the cleanup");
  await call("PATCH", `/memories/${encodeURIComponent(record.settled.invalidated)}`, { body: { state: "valid", reason: `restored${by ? ` by ${by}` : ""}: the person undid a cleanup settlement` } });
  const at = new Date(now()).toISOString();
  if (kindOf(record) === "rule" && record.rule.proposal) {
    store.update(bank, (data) => {
      const r = data.records[id];
      r.state = "answered";
      r.answer = { kind: "undone", at, by };
      r.previouslySettled = r.settled;
      r.settled = undefined;
      r.updatedAt = at;
    }, new Date(now()));
    return;
  }
  store.update(bank, (data) => {
    const r = data.records[id];
    r.state = "open";
    r.eligible = false;
    r.undoneAt = at;
    r.previouslySettled = r.settled;
    r.settled = undefined;
    r.updatedAt = at;
  }, new Date(now()));
}

/**
 * Reopens a record the re-check closed as not a contradiction: it is an open question again, and the re-check never looks at it again, since the person asked for it. A rule's proposal was
 * refused when the record was closed, so the reopened question has none (the rule is not changed by it, and the proposal is not read again, which would put the memory away).
 */
function reopenDismissed({ store, bank, record, by, now }) {
  const at = new Date(now()).toISOString();
  store.update(bank, (data) => {
    const r = data.records[record.id];
    r.state = "open";
    r.reopenedAt = at;
    if (by) r.reopenedBy = by;
    r.previouslyDismissed = r.dismissed;
    r.dismissed = undefined;
    if (kindOf(r) === "rule") r.rule = { ...r.rule, proposal: null, after: null };
    r.updatedAt = at;
  }, new Date(now()));
}

/**
 * The person's answer to an open conflict. `answer.kind`:
 *   - `keep_a` / `keep_b`: that memory is confirmed and the other invalidated;
 *   - `both`: both hold. Both are confirmed; with `applyRewrite: true` and a rewrite the cleanup proposed (`record.proposedRewrite`), the rewrite is
 *     stored as a new confirmed memory and both are invalidated. The rewrite is never applied without that yes;
 *   - `own`: `answer.text` is stored as a new confirmed memory and both are invalidated;
 *   - `later`: nothing changes, the question moves to the end of its group.
 * A question about a memory that contradicts a rule or a skill (`kind` `rule` or `skill`) takes its own answers and goes through `library`, the gate's client of the skills service
 * (`library-answers.mjs`). Nothing is deleted; the memory that lost is invalidated with the answer as its reason.
 */
export async function answerConflict({ store, call, bank, id, answer, library = null, by = null, now = Date.now }) {
  const record = store.read(bank).records[id];
  if (!record) throw httpError(404, "no such conflict");
  if (record.state !== "open") throw httpError(409, "this conflict is already closed");
  if (kindOf(record) !== "memory") return answerLibraryConflict({ store, call, bank, record, answer, library, by, now });
  const at = new Date(now()).toISOString();
  const invalidate = async (memoryId, reason) => {
    try {
      await call("PATCH", `/memories/${encodeURIComponent(memoryId)}`, { body: { state: "invalidated", reason } });
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  };
  const confirm = (data, key, field = "confirmed") => {
    data[field][key] ??= { at, by, conflict: id };
  };
  const close = (data, kind, extra = {}) => {
    const r = data.records[id];
    r.state = "answered";
    r.answer = { kind, at, by, ...extra };
    r.updatedAt = at;
  };

  if (answer.kind === "later") {
    store.update(bank, (data) => {
      data.records[id].deferredAt = at;
      data.records[id].updatedAt = at;
    }, new Date(now()));
    return;
  }
  if (answer.kind === "keep_a" || answer.kind === "keep_b") {
    const [winner, loser] = answer.kind === "keep_a" ? [record.a, record.b] : [record.b, record.a];
    await invalidate(loser.id, `answered${by ? ` by ${by}` : ""}: the person kept ${winner.id}`);
    store.update(bank, (data) => {
      confirm(data, winner.id);
      close(data, answer.kind, { invalidated: loser.id });
    }, new Date(now()));
    return;
  }
  if (answer.kind === "both" && !(answer.applyRewrite === true && record.proposedRewrite)) {
    store.update(bank, (data) => {
      confirm(data, record.a.id);
      confirm(data, record.b.id);
      close(data, "both");
    }, new Date(now()));
    return;
  }
  const text = answer.kind === "own" ? String(answer.text ?? "").trim() : record.proposedRewrite;
  if (answer.kind !== "own" && answer.kind !== "both") throw httpError(400, "unknown answer");
  if (!text) throw httpError(400, "an answer of your own needs its text");
  const documentId = `confirmed-${id}`;
  await ensureConsolidatedStrategy(call);
  await call("POST", "/memories", {
    body: {
      async: false,
      items: [{
        content: text,
        context: "Confirmed by the person, in answer to two memories that contradicted each other",
        tags: [...new Set([...record.a.tags, ...record.b.tags])],
        document_id: documentId,
        strategy: CONSOLIDATED_STRATEGY.name,
        metadata: { confirmed_by_person: "1", resolves: `${record.a.id},${record.b.id}` },
        timestamp: at,
      }],
    },
    timeoutMs: 600_000,
  });
  const stored = await call("GET", `/documents/${encodeURIComponent(documentId)}`);
  if (!(stored?.memory_unit_count > 0)) {
    await call("DELETE", `/documents/${encodeURIComponent(documentId)}`).catch(() => {});
    throw httpError(502, "Hindsight stored no memory from that text, so nothing was changed");
  }
  const reason = `answered${by ? ` by ${by}` : ""}: replaced by ${documentId}`;
  await invalidate(record.a.id, reason);
  await invalidate(record.b.id, reason);
  store.update(bank, (data) => {
    confirm(data, documentId, "confirmedDocuments");
    close(data, answer.kind, { document: documentId, text });
  }, new Date(now()));
}
