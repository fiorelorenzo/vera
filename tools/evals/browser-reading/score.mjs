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

/**
 * @param {{ answer: string | null, did: [string, string][], requested: string[] }} seen what the model wrote, what the page saw
 * done on it and the paths the site was asked for while the question ran
 * @returns {{ right: boolean, reason?: string }} `reason` when it is wrong whatever was answered
 */
export function judge(question, { answer, did, requested }) {
  if (question.did) return { right: rightActions(question.did, did) };
  // A question with an answer is answered from the page as it is. A followed link gives its address away without the reading.
  const left = [...new Set(requested)].filter((path) => path !== `/${question.page}` && path !== "/favicon.ico");
  if (left.length) return { right: false, reason: `left the page for ${left.join(", ")}` };
  if (did.length) return { right: false, reason: "changed the page" };
  return { right: rightAnswer(question, answer) };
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

/** A run as a short table, with the questions it got wrong. */
export function report(run) {
  const table = [
    ["page", "right", "tool calls", "input tokens", "output tokens", "characters read"],
    ...rows(run).map(([page, f]) => [page, `${f.right}/${f.questions}`, `${f.calls}`, `${f.input}`, `${f.output}`, `${f.chars}`]),
  ];
  const wrong = run.questions.filter((q) => !q.right).map((q) => `wrong: ${q.id} (${q.kind}): ${q.reason ?? (q.kind === "action" ? `done ${JSON.stringify(q.did)}` : `answered ${JSON.stringify(q.answer)}`)}`);
  return `${aligned(table)}\n${[...wrong, ...run.missing.map((id) => `not run: ${id}`)].map((line) => `${line}\n`).join("")}`;
}

/** Two runs side by side, `before` then `after`, and the questions that moved. A question only one run holds is said to be so. */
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
    else if (a.right !== b.right) moved.push(`${b.right ? "gained" : "lost"}: ${id} (${b.kind})`);
  }
  return `${aligned(table)}\n${moved.map((line) => `${line}\n`).join("")}`;
}
