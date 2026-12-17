#!/usr/bin/env node
// Compares what Hindsight recalls for a fixed list of queries before and after a change that touches how it embeds or ranks (the embedding model, the reranker), read only.
//
//   node tools/memory-recall-compare.mjs run  --bank <id> --queries <file> --out before.json [--url <hindsight>] [--key-file <file>] [--limit 10] [--label before]
//   node tools/memory-recall-compare.mjs diff before.json after.json [--json]
//
// `run` asks Hindsight's own recall route, `POST <url>/v1/default/banks/<bank>/memories/recall`, once per query (twice: the first answer of a fresh process pays for what it loads, the
// second is the one timed) and writes the top `limit` results of each, with their ids. It calls nothing else: no retain, no edit, no delete, no `/config`. The key is the Hindsight
// key (`HINDSIGHT_API_KEY` in the environment, or the first line of `--key-file`); it goes in an `Authorization` header and is never printed or written. The default address is the
// compose install's own Hindsight on its bridge (`src/services/memory-gate/hindsight-compose.mjs`), reachable from the host the install runs on.
//
// The queries file is JSON: an array of strings, or of `{ "id": "...", "query": "...", "expect": ["a substring a good answer holds", ...] }`. `expect` is optional; when present
// it is what turns the comparison from "the answers moved" into "the answers got better or worse": a query's score is how many of its `expect` strings appear, in any
// case, in the text of the top `limit` results. A memory keeps its id through a re-embed, so the two runs are compared by id.
//
// `diff` prints, per query, how many of the top `limit` results the two runs share, whether the first result is the same, the `expect` score of each and the time of each, then
// the means. Reading it: a high overlap and the same `expect` score say the change did not move recall; a low overlap says it did, and only the `expect` score, or reading
// the two lists in the files, says whether for the better.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEFAULT_URL = "http://172.30.6.10:8888";
const RECALL = (bank) => `/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`;

/** @returns {{ id: string, query: string, expect: string[] }[]} */
export function parseQueries(json) {
  if (!Array.isArray(json) || json.length === 0) throw new Error("the queries file must be a JSON array with at least one query");
  const seen = new Set();
  return json.map((item, i) => {
    const q = typeof item === "string" ? { query: item } : item;
    if (!q || typeof q.query !== "string" || !q.query.trim()) throw new Error(`query ${i + 1} has no text`);
    const id = String(q.id ?? `q${i + 1}`);
    if (seen.has(id)) throw new Error(`two queries are called ${id}`);
    seen.add(id);
    const expect = q.expect === undefined ? [] : q.expect;
    if (!Array.isArray(expect) || expect.some((e) => typeof e !== "string" || !e.trim())) throw new Error(`query ${id}: expect must be a list of non-empty strings`);
    return { id, query: q.query.trim(), expect };
  });
}

/**
 * One recall, timed. Only the recall route is ever called.
 * @param {{ url: string, bank: string, key: string, query: string, fetch?: typeof fetch }} args
 * @returns {Promise<{ ms: number, results: any[] }>}
 */
export async function recallOnce({ url, bank, key, query, fetch: fetchImpl = fetch }) {
  const started = performance.now();
  const res = await fetchImpl(`${url.replace(/\/+$/, "")}${RECALL(bank)}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    // `prefer_observations` is what the memory gate adds to every recall of an agent, so this is the recall an agent gets.
    body: JSON.stringify({ query, max_tokens: 4096, prefer_observations: true }),
    signal: AbortSignal.timeout(180_000),
  });
  const ms = Math.round(performance.now() - started);
  if (!res.ok) throw new Error(`recall answered ${res.status} for "${query.slice(0, 40)}"`);
  const body = await res.json();
  if (!Array.isArray(body.results)) throw new Error("recall answered no `results`");
  return { ms, results: body.results };
}

/** The top results of a recall, as what a comparison needs: the memory's id, its type and the start of its text (and all of it for the `expect` check). */
const digest = (results, limit) => results.slice(0, limit).map((r) => ({ id: String(r.id), type: r.type ?? null, text: String(r.text ?? "") }));

/** How many of `expect`'s strings the texts hold, case-insensitively. */
export const expectScore = (expect, results) => {
  const haystack = results.map((r) => r.text.toLowerCase()).join("\n");
  return expect.filter((e) => haystack.includes(e.toLowerCase())).length;
};

/** @param {{ url: string, bank: string, key: string, queries: ReturnType<typeof parseQueries>, limit?: number, label?: string, fetch?: typeof fetch, log?: (line: string) => void }} args */
export async function runQueries({ url, bank, key, queries, limit = 10, label = "run", fetch: fetchImpl = fetch, log = () => {} }) {
  const out = [];
  for (const q of queries) {
    await recallOnce({ url, bank, key, query: q.query, fetch: fetchImpl });
    const { ms, results } = await recallOnce({ url, bank, key, query: q.query, fetch: fetchImpl });
    const top = digest(results, limit);
    log(`${q.id}: ${top.length} results in ${ms} ms`);
    out.push({ id: q.id, query: q.query, expect: q.expect, ms, results: top });
  }
  return { label, bank, limit, at: new Date().toISOString(), queries: out };
}

const ratio = (n, d) => (d === 0 ? null : n / d);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * The comparison of two runs of the same queries, by query id.
 * @returns {{ rows: any[], summary: any }}
 */
export function compareRuns(before, after) {
  const later = new Map(after.queries.map((q) => [q.id, q]));
  const rows = [];
  for (const a of before.queries) {
    const b = later.get(a.id);
    if (!b) throw new Error(`the second run has no query ${a.id}`);
    if (b.query !== a.query) throw new Error(`query ${a.id} is not the same text in the two runs`);
    const k = Math.min(before.limit, after.limit);
    const x = a.results.slice(0, k).map((r) => r.id);
    const y = b.results.slice(0, k).map((r) => r.id);
    const shared = x.filter((id) => y.includes(id)).length;
    rows.push({
      id: a.id,
      query: a.query,
      k,
      shared,
      overlap: ratio(shared, Math.max(x.length, y.length)),
      sameFirst: x.length > 0 && x[0] === y[0],
      expect: a.expect.length,
      expectBefore: a.expect.length ? expectScore(a.expect, a.results.slice(0, k)) : null,
      expectAfter: a.expect.length ? expectScore(a.expect, b.results.slice(0, k)) : null,
      msBefore: a.ms,
      msAfter: b.ms,
      countBefore: x.length,
      countAfter: y.length,
    });
  }
  const judged = rows.filter((r) => r.expect > 0);
  const summary = {
    queries: rows.length,
    meanOverlap: mean(rows.map((r) => r.overlap).filter((o) => o !== null)),
    sameFirst: rows.filter((r) => r.sameFirst).length,
    judged: judged.length,
    expectBefore: judged.reduce((n, r) => n + r.expectBefore, 0),
    expectAfter: judged.reduce((n, r) => n + r.expectAfter, 0),
    expectTotal: judged.reduce((n, r) => n + r.expect, 0),
    medianMsBefore: median(rows.map((r) => r.msBefore)),
    medianMsAfter: median(rows.map((r) => r.msAfter)),
  };
  return { rows, summary };
}

const pct = (n) => (n === null ? "-" : `${Math.round(n * 100)}%`);
export function formatComparison({ rows, summary }, { before = "before", after = "after" } = {}) {
  const lines = [`query | shared of top-k | first same | expect ${before} -> ${after} | ms ${before} -> ${after}`];
  for (const r of rows) {
    lines.push(
      `${r.id} | ${r.shared}/${Math.max(r.countBefore, r.countAfter)} (${pct(r.overlap)}) | ${r.sameFirst ? "yes" : "no"} | ${r.expect ? `${r.expectBefore}/${r.expect} -> ${r.expectAfter}/${r.expect}` : "-"} | ${r.msBefore} -> ${r.msAfter}`,
    );
  }
  lines.push("");
  lines.push(`${summary.queries} queries: mean overlap of the top results ${pct(summary.meanOverlap)}, same first result in ${summary.sameFirst}`);
  if (summary.judged) lines.push(`${summary.judged} queries with expected strings: ${before} found ${summary.expectBefore} of ${summary.expectTotal}, ${after} found ${summary.expectAfter}`);
  lines.push(`median time of a recall: ${summary.medianMsBefore} ms -> ${summary.medianMsAfter} ms`);
  return lines.join("\n");
}

const USAGE = `usage:
  memory-recall-compare.mjs run  --bank <id> --queries <file> --out <file> [--url <hindsight>] [--key-file <file>] [--limit 10] [--label <name>]
  memory-recall-compare.mjs diff <first.json> <second.json> [--json]
The Hindsight key is HINDSIGHT_API_KEY or the first line of --key-file. Only Hindsight's recall route is called.`;

function flags(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a.startsWith("--")) {
      const value = argv[(i += 1)];
      if (value === undefined) throw new Error(`${a} needs a value`);
      opts[a.slice(2)] = value;
    } else opts._.push(a);
  }
  return opts;
}

export async function main(argv, { env = process.env, log = console.log, fetch: fetchImpl = fetch } = {}) {
  const [command, ...rest] = argv;
  try {
    const opts = flags(rest);
    if (command === "run") {
      for (const required of ["bank", "queries", "out"]) if (!opts[required]) throw new Error(`--${required} is required`);
      const key = (opts["key-file"] ? readFileSync(opts["key-file"], "utf8").split("\n")[0] : env.HINDSIGHT_API_KEY ?? "").trim();
      if (!key) throw new Error("no Hindsight key: set HINDSIGHT_API_KEY or pass --key-file");
      const limit = opts.limit ? Number(opts.limit) : 10;
      if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive whole number");
      const queries = parseQueries(JSON.parse(readFileSync(opts.queries, "utf8")));
      const run = await runQueries({ url: opts.url ?? DEFAULT_URL, bank: opts.bank, key, queries, limit, label: opts.label ?? "run", fetch: fetchImpl, log });
      writeFileSync(opts.out, `${JSON.stringify(run, null, 2)}\n`);
      log(`${run.queries.length} queries written to ${opts.out}`);
      return 0;
    }
    if (command === "diff") {
      if (opts._.length !== 2) throw new Error("diff takes two result files");
      const [first, second] = opts._.map((file) => JSON.parse(readFileSync(file, "utf8")));
      const comparison = compareRuns(first, second);
      log(opts.json ? JSON.stringify(comparison, null, 2) : formatComparison(comparison, { before: first.label, after: second.label }));
      return 0;
    }
    throw new Error("the command is run or diff");
  } catch (err) {
    console.error(`${err.message}\n\n${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));
