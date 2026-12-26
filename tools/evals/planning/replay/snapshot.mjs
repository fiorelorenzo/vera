#!/usr/bin/env node
// The board of a case as Linear held it at a time, and the cards filed afterwards: `board.json` and `filed.json` of the case
// directory (docs/evals-planning-replay.md, "Making a case"). Reads only. The key comes in `LINEAR_API_KEY`, or in the
// variable `--key-env` names.
//
//   snapshot.mjs --at 2026-01-02T10:00:00Z --team APP --initiative Shop [--label shop] [--filed APP-7,APP-8] --out <case dir>
//
// State, title and project are wound back through each card's history. A description has no history there: it is cut to its
// start, and what names a later card or a later date is taken out of it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    at: { type: "string" },
    team: { type: "string" },
    initiative: { type: "string", multiple: true, default: [] },
    label: { type: "string", multiple: true, default: [] },
    filed: { type: "string", default: "" },
    "filed-until": { type: "string" },
    out: { type: "string" },
    "key-env": { type: "string", default: "LINEAR_API_KEY" },
  },
});
const KEY = process.env[values["key-env"]];
const at = Date.parse(values.at ?? "");
if (!KEY || Number.isNaN(at) || !values.team || !values.out || !(values.initiative.length + values.label.length)) {
  console.error("snapshot.mjs --at <time> --team <key> (--initiative <name> | --label <name>) [--filed K-1,K-2] [--filed-until <time>] [--key-env VAR] --out <case dir>");
  process.exit(2);
}
/** Where a filed card's title is read: the end of the session that filed it. */
const filedUntil = values["filed-until"] ? Date.parse(values["filed-until"]) : at + 86_400_000;
const SUMMARY = 1_000;
const DONE_WINDOW_MS = 90 * 86_400_000;

async function query(text, variables = {}) {
  const res = await fetch("https://api.linear.app/graphql", { method: "POST", headers: { authorization: KEY, "content-type": "application/json" }, body: JSON.stringify({ query: text, variables }) });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.errors) throw new Error(`Linear: ${res.status} ${JSON.stringify(body?.errors ?? body).slice(0, 400)}`);
  return body.data;
}

/** Every node of a top-level connection, page by page. */
async function all(name, fields, filter, size) {
  const nodes = [];
  let after = null;
  do {
    const data = await query(`query($after: String, $filter: ${filter.type}) { ${name}(first: ${size}, after: $after, includeArchived: true, filter: $filter) { pageInfo { hasNextPage endCursor } nodes { ${fields} } } }`, { after, filter: filter.value });
    nodes.push(...data[name].nodes);
    after = data[name].pageInfo.hasNextPage ? data[name].pageInfo.endCursor : null;
  } while (after);
  return nodes;
}

const lower = (text) => String(text).toLowerCase();
const ISSUE = "id identifier number title description createdAt updatedAt completedAt canceledAt archivedAt url state { name type } project { id } projectMilestone { name } labels(first: 12) { nodes { name } }";
const EVENT = "createdAt fromTitle toTitle fromState { name type } toState { name type } fromProject { id } toProject { id }";

const PROJECT = "id name createdAt completedAt canceledAt archivedAt initiatives(first: 5) { nodes { name } } projectMilestones(first: 20) { nodes { name createdAt } }";
const projects = new Map((await all("projects", PROJECT, { type: "ProjectFilter", value: {} }, 15)).map((each) => [each.id, each]));
const ofInitiative = (project) => Boolean(project?.initiatives.nodes.some((initiative) => values.initiative.some((each) => lower(each) === lower(initiative.name))));
const inScope = (issue) => issue.labels.nodes.some((label) => values.label.some((each) => lower(each) === lower(label.name))) || ofInitiative(projects.get(issue.project?.id));

const issues = await all("issues", ISSUE, { type: "IssueFilter", value: { team: { key: { eq: values.team } } } }, 50);
const filedKeys = values.filed.split(",").filter(Boolean);
const existing = issues.filter((issue) => Date.parse(issue.createdAt) < at);
/** The highest number there was: a key above it was not yet anybody's. */
const last = Math.max(0, ...existing.map((issue) => issue.number));

/** The events of a card, oldest first. */
async function historyOf(ids) {
  const found = new Map();
  for (let start = 0; start < ids.length; start += 20) {
    const data = await query(`query($ids: [ID!]) { issues(first: 20, includeArchived: true, filter: { id: { in: $ids } }) { nodes { id history(first: 50) { pageInfo { hasNextPage endCursor } nodes { ${EVENT} } } } } }`, { ids: ids.slice(start, start + 20) });
    for (const issue of data.issues.nodes) {
      const events = issue.history.nodes;
      let page = issue.history.pageInfo;
      while (page.hasNextPage) {
        const more = await query(`query($id: String!, $after: String) { issue(id: $id) { history(first: 50, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${EVENT} } } } }`, { id: issue.id, after: page.endCursor });
        events.push(...more.issue.history.nodes);
        page = more.issue.history.pageInfo;
      }
      found.set(issue.id, events.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    }
  }
  return found;
}

const filed = issues.filter((issue) => filedKeys.includes(issue.identifier));
const lost = filedKeys.filter((key) => !filed.some((issue) => issue.identifier === key));
if (lost.length) throw new Error(`not on the board: ${lost.join(", ")}`);
const candidates = existing.filter((issue) => !filedKeys.includes(issue.identifier));
const history = await historyOf([...candidates, ...filed].filter((issue) => Date.parse(issue.updatedAt) >= at).map((issue) => issue.id));

/** What a field held at `when`: the last change before it, else what the first change after it replaced, else what it holds. */
function then(events, when, from, to, now) {
  const before = events.filter((event) => Date.parse(event.createdAt) <= when && event[to] !== null && event[to] !== undefined).at(-1);
  if (before) return before[to];
  const after = events.find((event) => Date.parse(event.createdAt) > when && event[from] !== null && event[from] !== undefined);
  return after ? after[from] : now;
}

const KEYS = new RegExp(`(?<![A-Za-z0-9-])${values.team}-(\\d+)`, "g");
const later = (date) => Date.parse(date) > at;
/** A description without what could only have been written later. */
const scrub = (text) =>
  String(text ?? "")
    .split("\n")
    .filter((line) => !(line.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? []).some(later))
    .join("\n")
    .replace(KEYS, (key, number) => (Number(number) > last || filedKeys.includes(key) ? "another card" : key))
    .slice(0, SUMMARY);

const cards = candidates
  .map((issue) => {
    const events = history.get(issue.id) ?? [];
    const state = then(events, at, "fromState", "toState", issue.state);
    const project = then(events, at, "fromProject", "toProject", issue.project);
    // Scope is judged on where the card was then.
    if (!inScope({ labels: issue.labels, project })) return null;
    const closed = state.type === "completed" || state.type === "canceled" || state.type === "duplicate";
    const changed = events.filter((event) => Date.parse(event.createdAt) <= at).at(-1)?.createdAt;
    const updatedAt = Date.parse(issue.updatedAt) < at ? issue.updatedAt : (changed ?? issue.createdAt);
    const closedAt = [issue.completedAt, issue.canceledAt].find((each) => each && Date.parse(each) <= at) ?? updatedAt;
    return {
      key: issue.identifier,
      // Archived by then: a tracker's list leaves it out, so the run does not see it; the score still does.
      ...(Date.parse(issue.archivedAt ?? "") < at ? { archived: true } : {}),
      title: scrub(then(events, at, "fromTitle", "toTitle", issue.title)),
      state: state.type === "completed" ? "done" : closed ? "canceled" : "open",
      status: state.name,
      statusType: state.type,
      project: projects.get(project?.id)?.name,
      ...(issue.projectMilestone ? { milestone: issue.projectMilestone.name } : {}),
      labels: issue.labels.nodes.map((label) => label.name),
      summary: scrub(issue.description),
      url: issue.url.replace(/(\/issue\/[^/]+)\/.*$/, "$1"),
      createdAt: issue.createdAt,
      updatedAt,
      ...(closed ? { closedAt } : {}),
    };
  })
  // The board a plan reads holds what was closed lately only.
  .filter((card) => card && (card.state === "open" || Date.parse(card.closedAt) >= at - DONE_WINDOW_MS));

const past = (date) => Boolean(date) && Date.parse(date) < at;
/** The projects there were: those still running, and those a card of the board is in. */
const boardProjects = [...projects.values()]
  .filter((project) => past(project.createdAt) && (cards.some((card) => !card.archived && card.project === project.name) || (ofInitiative(project) && ![project.completedAt, project.canceledAt, project.archivedAt].some(past))))
  .map((project) => ({ name: project.name, milestones: project.projectMilestones.nodes.filter((each) => past(each.createdAt)).map((each) => each.name) }));
const board = { at: new Date(at).toISOString(), projects: boardProjects, labels: [...new Set(cards.flatMap((card) => card.labels))].sort(), cards };
const answer = filed
  .sort((a, b) => a.number - b.number)
  .map((issue) => ({
    key: issue.identifier,
    title: then(history.get(issue.id) ?? [], filedUntil, "fromTitle", "toTitle", issue.title),
    body: issue.description ?? "",
    project: projects.get(issue.project?.id)?.name,
    createdAt: issue.createdAt,
  }));

const out = resolve(values.out);
mkdirSync(out, { recursive: true, mode: 0o700 });
writeFileSync(join(out, "board.json"), `${JSON.stringify(board, null, 1)}\n`, { mode: 0o600 });
writeFileSync(join(out, "filed.json"), `${JSON.stringify(answer, null, 1)}\n`, { mode: 0o600 });
const count = (state) => cards.filter((card) => !card.archived && card.state === state).length;
console.log(`${out}: ${count("open")} open, ${count("done")} done, ${count("canceled")} canceled and ${cards.filter((card) => card.archived).length} archived cards, ${boardProjects.length} projects; ${answer.length} filed`);
