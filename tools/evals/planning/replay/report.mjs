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
const METRICS = [
  ["filed cards", (s) => s.cards.expected],
  ["found", (s) => s.cards.found],
  ["found in full", (s) => s.cards.full],
  ["missed", (s) => s.cards.missed.length],
  ["proposed", (s) => s.cards.produced],
  ["of them created at once, with no plan", (s) => s.cards.direct],
  ["added, asked for", (s) => s.cards.added.filter((each) => each.kind === "asked").length],
  ["added, not asked", (s) => s.cards.added.filter((each) => each.kind !== "asked").length],
  ["doubles not marked", (s) => s.doubles.same.length],
  ["doubles marked", (s) => s.doubles.marked.length],
  ["code claims checked", (s) => s.claims.true + s.claims.false.length + s.claims.imprecise.length],
  ["false claims", (s) => s.claims.false.length],
  ["imprecise claims", (s) => s.claims.imprecise.length],
  ["claims not proven", (s) => s.claims.unproven.length + s.claims.unchecked],
  ["broken citations", (s) => `${s.claims.citations.broken.length}/${s.claims.citations.checked}`],
  ["questions asked", (s) => s.questions.asked],
  ["answered by the code", (s) => s.questions.answerable.length],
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
  found: score.cards.matches.filter((each) => each.produced.length).map((each) => `${each.key} ${each.title}`),
  doubles: score.doubles.same.map((each) => `${each.title} = ${each.existing}`),
  false: [...score.claims.false.map((each) => each.claim), ...score.claims.citations.broken.map((each) => `${each.cite}: ${each.why}`)],
});

const without = (all, other) => all.filter((each) => !other.includes(each));
const section = (title, items) => (items.length ? [`${title}:`, ...items.map((each) => `- ${each}`), ""] : []);

function caseReport(name, a, b, labels) {
  const head = b ? [`| | ${labels[0]} | ${labels[1]} |`, "| --- | ---: | ---: |"] : [`| | ${labels[0]} |`, "| --- | ---: |"];
  const rows = METRICS.map(([title, read]) => `| ${title} | ${[a, b].filter(Boolean).map(read).join(" | ")} |`);
  const out = [`## ${name}`, "", ...head, ...rows, ""];
  if (b) {
    const [one, two] = [named(a), named(b)];
    out.push(
      ...section(`Found only by ${labels[1]}`, without(two.found, one.found)),
      ...section(`Found only by ${labels[0]}`, without(one.found, two.found)),
      ...section(`Doubles only in ${labels[1]}`, without(two.doubles, one.doubles)),
      ...section(`False claims of ${labels[0]}`, one.false),
      ...section(`False claims of ${labels[1]}`, two.false),
    );
    if (JSON.stringify(a.commits) !== JSON.stringify(b.commits)) out.push("The two were scored on different commits: the case changed between them.", "");
    if (a.judge !== b.judge) out.push(`Judged by different models (${a.judge}, ${b.judge}).`, "");
  } else {
    const one = named(a);
    out.push(...section("Missed", a.cards.missed.map((each) => `${each.key} ${each.title}`)), ...section("Added", a.cards.added.map((each) => `${each.title} (${each.kind})`)), ...section("Doubles not marked", one.doubles), ...section("False claims", one.false), ...section("Asked though the code answers", a.questions.answerable.map((each) => each.question)));
  }
  const stopped = [a, b].filter(Boolean).map((score, at) => (score.stopped === "done" ? null : `${labels[at]} stopped early: ${score.stopped}`)).filter(Boolean);
  return [...out, ...stopped, ...(stopped.length ? [""] : [])].join("\n");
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
