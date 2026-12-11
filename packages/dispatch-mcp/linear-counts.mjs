#!/usr/bin/env node
// Counting issues without dumping them (LOR-298).
//
// Asked from the chat how many issues sat in `Todo`, the everyday voice called `list_issues`
// with no narrow filter: 156,168 characters, of which the model saw
// `... [truncated: 156168 chars exceeded 120000 limit] ...`. The cut lands mid-payload, so the
// surviving tail carried `hasNextPage: false` while issues were missing from the body, which
// is a wrong answer that looks complete. The assistant refused to give a number, which was the
// right call and is not a fix.
//
// So the count is computed where the data is. Each page asks for `id` and the state name only,
// which is two orders of magnitude smaller than an issue payload, and the result that crosses
// into the model is a handful of numbers.
//
// Usage:
//   linear-counts.mjs [client ...] [--json]     default: every client with a linear.pat
// As a module: counts(client) -> { client, workspace, total, byState, byStateType, projectless }

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { clientsDir } from "@assistant/core/install.mjs";

const PAGE = 250;

export function clientsWithKey() {
  const dir = clientsDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((c) => existsSync(join(dir, c, "linear.pat")));
}

async function call(client, query, variables) {
  const key = readFileSync(join(clientsDir(), client, "linear.pat"), "utf8").trim();
  const r = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: key, "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(j.errors.map((e) => e.message).join("; "));
  return j.data;
}

export async function counts(client) {
  const workspace = (await call(client, `{ organization{ name } }`)).organization.name;
  const byState = {};
  const byStateType = {};
  let total = 0;
  let projectless = 0;
  let cursor = null;

  // Paginated on purpose: a workspace past 250 issues would otherwise report the first page as
  // the whole truth, which is the same class of quiet wrong answer this file exists to remove.
  for (;;) {
    const page = await call(
      client,
      `query($c:String){ issues(first:${PAGE}, after:$c, filter:{ state:{ type:{ nin:["completed","canceled"] } } }){
         nodes{ id project{ id } state{ name type } } pageInfo{ hasNextPage endCursor } } }`,
      { c: cursor },
    );
    for (const i of page.issues.nodes) {
      total++;
      byState[i.state.name] = (byState[i.state.name] ?? 0) + 1;
      byStateType[i.state.type] = (byStateType[i.state.type] ?? 0) + 1;
      if (!i.project) projectless++;
    }
    if (!page.issues.pageInfo.hasNextPage) break;
    cursor = page.issues.pageInfo.endCursor;
  }
  return { client, workspace, total, byState, byStateType, projectless };
}

export async function allCounts(clients = clientsWithKey()) {
  const out = [];
  for (const c of clients) {
    try { out.push(await counts(c)); }
    catch (e) { out.push({ client: c, error: String(e.message).slice(0, 200) }); }
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  const named = argv.filter((a) => !a.startsWith("--"));
  const rows = await allCounts(named.length ? named : undefined);
  if (argv.includes("--json")) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    for (const r of rows) {
      if (r.error) { console.log(`${r.client}: ${r.error}`); continue; }
      const states = Object.entries(r.byState).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ");
      console.log(`${r.workspace} (${r.client}): ${r.total} open -> ${states}${r.projectless ? `; ${r.projectless} with no project` : ""}`);
    }
  }
}
