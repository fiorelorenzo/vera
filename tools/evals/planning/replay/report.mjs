// The score of each case, of one run or of two side by side: what moved, in numbers and by name. Code only.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { inputOf } from "./model.mjs";

/** The scores under a run's directory, by case. */
function loadRun(dir) {
  const scores = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name, "score.json");
    if (entry.isDirectory() && existsSync(file)) scores.set(entry.name, JSON.parse(readFileSync(file, "utf8")));
  }
  return scores;
}

const k = (value) => `${Math.round(value / 1000)}k`;
/** A measure of one part of the score, which may not have been judged. */
const of = (part, title, read) => [title, (score) => (score[part] ? read(score[part], score) : "not scored")];
const METRICS = [
  of("cards", "filed cards", (cards) => cards.expected),
  of("cards", "found", (cards) => cards.found),
  of("cards", "found in full", (cards) => cards.full),
  of("cards", "missed", (cards) => cards.missed.length),
  of("cards", "done-when conditions met", (cards) => `${cards.conditions.met}/${cards.conditions.asked}${cards.conditions.uncounted ? ` (${cards.conditions.uncounted} cards not counted)` : ""}`),
  of("cards", "most filed cards one card covers", (cards) => cards.widest),
  of("cards", "filed cards a replay cannot find, found", (cards) => `${cards.apart.found}/${cards.apart.expected}`),
  of("cards", "proposed", (cards) => cards.produced),
  of("cards", "of them created at once, with no plan", (cards) => cards.direct),
  of("cards", "added, asked for", (cards) => cards.added.filter((each) => each.kind === "asked").length),
  of("cards", "added, not asked", (cards) => cards.added.filter((each) => each.kind !== "asked").length),
  of("doubles", "doubles not marked", (doubles) => doubles.same.length),
  of("doubles", "doubles marked", (doubles) => doubles.marked.length),
  of("claims", "code claims checked", (claims) => claims.true + claims.false.length + claims.imprecise.length),
  of("claims", "false claims", (claims) => claims.false.length),
  of("claims", "imprecise claims", (claims) => claims.imprecise.length),
  of("claims", "claims not proven", (claims) => claims.unproven.length + claims.unchecked),
  of("citations", "broken citations", (citations) => `${citations.broken.length}/${citations.checked}`),
  of("questions", "questions asked", (questions) => questions.asked),
  of("questions", "answered by the code", (questions) => questions.answerable.length),
  ["failed tool calls", (score) => score.failedCalls.length],
  ["input tokens (run)", (s) => k(inputOf(s.usage.runTotal))],
  ["of which cached", (s) => k(s.usage.runTotal.cacheRead)],
  ["output tokens (run)", (s) => k(s.usage.runTotal.output)],
  ["list price (run), $", (s) => s.usage.runTotal.usd.toFixed(2)],
  ["time (run), min", (s) => (s.usage.ms / 60_000).toFixed(1)],
  ["input tokens (judge)", (s) => k(inputOf(s.usage.judge))],
  ["list price (judge), $", (s) => s.usage.judge.usd.toFixed(2)],
];

/** What one score names, for telling two apart. */
const named = (score) => ({
  found: (score.cards?.matches ?? []).filter((each) => each.produced.length).map((each) => `${each.key} ${each.title}`),
  doubles: (score.doubles?.same ?? []).map((each) => `${each.title} = ${each.existing}`),
  false: [...(score.claims?.false ?? []).map((each) => each.claim), ...score.citations.broken.map((each) => `${each.cite}: ${each.why}`)],
});

const without = (all, other) => all.filter((each) => !other.includes(each));
const section = (title, items) => (items.length ? [`${title}:`, ...items.map((each) => `- ${each}`), ""] : []);
const failures = (score) => score.failedCalls.map((each) => `${each.tool}: ${each.said.replace(/\s+/g, " ").slice(0, 200)}`);

function caseReport(name, a, b, labels) {
  const head = b ? [`| | ${labels[0]} | ${labels[1]} |`, "| --- | ---: | ---: |"] : [`| | ${labels[0]} |`, "| --- | ---: |"];
  const rows = METRICS.map(([title, read]) => `| ${title} | ${[a, b].filter(Boolean).map(read).join(" | ")} |`);
  const out = [`## ${name}`, "", ...head, ...rows, ""];
  if (b) {
    const [one, two] = [named(a), named(b)];
    // What one of the two did not judge is no difference between them.
    if (a.cards && b.cards) out.push(...section(`Found only by ${labels[1]}`, without(two.found, one.found)), ...section(`Found only by ${labels[0]}`, without(one.found, two.found)));
    if (a.doubles && b.doubles) out.push(...section(`Doubles only in ${labels[1]}`, without(two.doubles, one.doubles)));
    out.push(...section(`False claims of ${labels[0]}`, one.false), ...section(`False claims of ${labels[1]}`, two.false));
    out.push(...section(`Failed tool calls of ${labels[0]}`, failures(a)), ...section(`Failed tool calls of ${labels[1]}`, failures(b)));
    if (JSON.stringify(a.commits) !== JSON.stringify(b.commits)) out.push("The two were scored on different commits: the case changed between them.", "");
    if (a.judge !== b.judge) out.push(`Judged by different models (${a.judge}, ${b.judge}).`, "");
  } else {
    const one = named(a);
    out.push(
      ...section("Missed", (a.cards?.missed ?? []).map((each) => `${each.key} ${each.title}`)),
      ...section("Filed after seeing what a replay has not", (a.cards?.apart.cards ?? []).map((each) => `${each.key} ${each.title} (${each.needs}, ${each.found ? "found" : "not found"})`)),
      ...section("Added", (a.cards?.added ?? []).map((each) => `${each.title} (${each.kind})`)),
      ...section("Doubles not marked", one.doubles),
      ...section("False claims", one.false),
      ...section("Asked though the code answers", (a.questions?.answerable ?? []).map((each) => each.question)),
      ...section("Failed tool calls", failures(a)),
    );
  }
  const notes = [a, b].flatMap((score, at) => {
    if (!score) return [];
    return [...(score.stopped === "done" ? [] : [`${labels[at]} stopped early: ${score.stopped}`]), ...score.incomplete.map((each) => `${labels[at]} was not fully scored, ${each.part}: ${each.why}`)];
  });
  return [...out, ...notes, ...(notes.length ? [""] : [])].join("\n");
}

/** A Markdown report of the run at `one`, or of it beside the run at `two`. */
export function report(one, two, labels = [one, two].map((dir) => (dir ? basename(dir) : dir))) {
  const a = loadRun(one);
  const b = two ? loadRun(two) : null;
  const cases = [...new Set([...a.keys(), ...(b?.keys() ?? [])])].sort();
  if (!cases.length) return "No score found.\n";
  const out = ["# Planning replay", ""];
  for (const name of cases) {
    const x = a.get(name);
    const y = b?.get(name);
    if (b && (!x || !y)) out.push(`## ${name}`, "", `Scored only in ${x ? labels[0] : labels[1]}.`, "");
    else out.push(caseReport(name, x, y, labels));
  }
  return `${out.join("\n").trimEnd()}\n`;
}
