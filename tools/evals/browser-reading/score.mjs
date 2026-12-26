// What code decides in the browser reading eval (docs/develop/evals-browser-reading.md): whether a question was answered or done,
// what a run comes to page by page, and what changed between two runs. No model judges anything.

const FIGURES = ["right", "calls", "input", "output", "chars"];

const plain = (text) =>
  String(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/["'`*]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "");

/** The value on the last `ANSWER:` line of what the model wrote, or null. */
export function answerOf(said) {
  const lines = [...String(said).matchAll(/^\W*ANSWER:(.*)$/gim)];
  return lines.length ? lines.at(-1)[1].trim() : null;
}

const rightAnswer = (question, answer) => {
  if (answer === null) return false;
  // One number and no other: a line that offers two has not answered.
  if (question.number !== undefined) {
    const numbers = answer.match(/\d+(?:\.\d+)?/g) ?? [];
    return numbers.length === 1 && Number(numbers[0]) === question.number;
  }
  if (question.address !== undefined) return plain(answer).replace(/^https?:\/\/[^/]+/, "") === question.address;
  return plain(answer) === plain(question.text);
};

/** The same things done, in any order, each at least once: nothing missing and nothing besides. */
const rightActions = (expected, did) => {
  const set = (events) => [...new Set(events.map(([name, value]) => `${name} ${plain(value)}`))].sort().join("\n");
  return set(expected) === set(did);
};

/** @param {{ answer: string | null, did: [string, string][] }} seen what the model wrote and what the page saw */
export function isRight(question, { answer, did }) {
  if (question.did) return rightActions(question.did, did);
  // A question with an answer asks for nothing to be changed.
  return did.length === 0 && rightAnswer(question, answer);
}

function sum(results) {
  const total = { questions: results.length, right: 0, calls: 0, input: 0, output: 0, chars: 0 };
  for (const result of results) for (const key of FIGURES) total[key] += Number(result[key]);
  return total;
}

/** A run's figures for each page and in all. */
export function summarise(results) {
  const pages = {};
  for (const result of results) (pages[result.page] ??= []).push(result);
  return { pages: Object.fromEntries(Object.entries(pages).map(([page, of]) => [page, sum(of)])), total: sum(results) };
}

const rows = (run) => [...Object.entries(run.summary.pages), ["all", run.summary.total]];

function aligned(table) {
  const widths = table[0].map((_, column) => Math.max(...table.map((row) => row[column].length)));
  return table.map((row) => row.map((cell, column) => (column ? cell.padStart(widths[column]) : cell.padEnd(widths[column]))).join("  ")).join("\n");
}

/** The tools a question was answered with, each once. */
const toolsOf = (result) => [...new Set(result.tools)].sort().join(", ");

/** A run as a short table, with the questions it got wrong and those the model ran a script for instead of only reading. */
export function report(run) {
  const table = [
    ["page", "right", "tool calls", "input tokens", "output tokens", "characters read"],
    ...rows(run).map(([page, f]) => [page, `${f.right}/${f.questions}`, `${f.calls}`, `${f.input}`, `${f.output}`, `${f.chars}`]),
  ];
  const wrong = run.questions.filter((q) => !q.right).map((q) => `wrong: ${q.id} (${q.kind}): ${q.did.length || q.kind === "action" ? `done ${JSON.stringify(q.did)}` : `answered ${JSON.stringify(q.answer)}`}`);
  const scripted = run.questions.filter((q) => q.tools.includes("evaluate_script")).map((q) => `by script: ${q.id}`);
  return `${aligned(table)}\n${[...wrong, ...scripted, ...run.missing.map((id) => `not run: ${id}`)].map((line) => `${line}\n`).join("")}`;
}

/**
 * Two runs side by side, `before` then `after`, and the questions that moved: right or wrong, or answered with other tools, which
 * is how an answer the reading no longer holds shows when the model finds it another way. A question only one run holds is said to be so.
 */
export function compare(before, after) {
  const pages = [...new Set([...rows(before), ...rows(after)].map(([page]) => page))].sort((a, b) => (a === "all") - (b === "all"));
  const side = (run, page, figure) => Object.fromEntries(rows(run))[page]?.[figure];
  const cell = (page, figure) => `${side(before, page, figure) ?? "-"} -> ${side(after, page, figure) ?? "-"}`;
  const table = [["page", "questions", "right", "tool calls", "input tokens", "output tokens", "characters read"], ...pages.map((page) => [page, cell(page, "questions"), ...FIGURES.map((figure) => cell(page, figure))])];
  const was = new Map(before.questions.map((q) => [q.id, q]));
  const is = new Map(after.questions.map((q) => [q.id, q]));
  const moved = [];
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    const a = was.get(id);
    const b = is.get(id);
    if (!a || !b) moved.push(`only ${a ? "before" : "after"}: ${id}`);
    else {
      if (a.right !== b.right) moved.push(`${b.right ? "gained" : "lost"}: ${id} (${b.kind})`);
      if (toolsOf(a) !== toolsOf(b)) moved.push(`tools: ${id}: ${toolsOf(a)} -> ${toolsOf(b)}`);
    }
  }
  return `${aligned(table)}\n${moved.map((line) => `${line}\n`).join("")}`;
}
