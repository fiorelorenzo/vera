// What a plan reads and writes on a GitHub tracker link, as the person, with their own sign-in to the installation's App
// (docs/develop/servers/planning.md, "Whose access"): GitHub holds every call to what both the person and the App may do. The head asks
// (`POST /v1/github/tracker-call`, their signed identity) for the planning service; nothing else reaches this. A link is a
// repository's issues (`r<repository id>`) or a Projects board (`PVT_…`), whose issues are made in the first repository the
// Vera project links and then added to the board.
import { ChangeError } from "./changes.mjs";

const ISSUES_ID = /^r([1-9][0-9]{0,15})$/;
const BOARD_ID = /^PVT_[A-Za-z0-9_-]{5,80}$/;
const PAGE = 100;
const MAX_PAGES = 10;

const fail = (message, code = "invalid", status = 422) => new ChangeError(message, { code, status });
const notFound = () => fail("not found", "not_found", 404);

const issueOf = (issue) => ({
  number: issue.number,
  id: issue.id,
  nodeId: issue.node_id,
  title: issue.title,
  body: issue.body ?? "",
  state: issue.state,
  stateReason: issue.state_reason ?? null,
  url: issue.html_url,
  createdAt: issue.created_at,
  updatedAt: issue.updated_at,
  user: issue.user?.login ?? null,
  milestone: issue.milestone?.number ?? null,
  labels: (issue.labels ?? []).map((label) => label.name),
  assignees: (issue.assignees ?? []).map((each) => each.login),
  comments: issue.comments ?? 0,
});

/** Only what a plan marked as its own is closed: a plan's marker is hidden in the text of what it made. */
function ownOf(plan, value) {
  if (!/^plan-[0-9a-f]{16}$/.test(plan ?? "") || !String(value ?? "").includes(`vera:plan ${plan}/`)) throw fail("a plan closes only what it made", "forbidden", 403);
}
const milestoneOf = ({ number, title, description, state, html_url: url }) => ({ number, title, description: description ?? "", state, url });

const number = (value) => {
  if (Number.isInteger(value) && value > 0) return value;
  throw fail("a number is needed");
};
const text = (value, max) => {
  if (typeof value === "string" && value.length <= max) return value;
  throw fail("a text is too long or missing");
};

/** Every page of a list, to a bound. */
async function every(read) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const some = await read(page);
    all.push(...some);
    if (some.length < PAGE) return { items: all, more: false };
  }
  return { items: all, more: true };
}

/** A card of a plan's board read (`planning/board.mjs`), from an issue of the REST API or of the GraphQL one. */
const boardCard = ({ number: issue, title, body, state, reason, url, updatedAt, closedAt, repository, milestone }) => ({
  id: `${repository.split("/")[1]}#${issue}`,
  cardId: String(issue),
  container: repository,
  title,
  state: state.toLowerCase() === "open" ? "open" : reason?.toLowerCase() === "not_planned" || reason?.toLowerCase() === "duplicate" ? "canceled" : "done",
  url,
  updatedAt,
  ...(closedAt ? { closedAt } : {}),
  description: (body ?? "").slice(0, 1000),
  ...(milestone ? { milestone } : {}),
});

const BOARD_ITEMS =
  "query($board: ID!, $after: String) { node(id: $board) { ... on ProjectV2 { items(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { content { ... on Issue { number title body state stateReason url updatedAt closedAt repository { nameWithOwner } milestone { title } } } } } } } }";

/** The issues on a Projects board, whichever repository each is in, and what closed before `since` left out. */
async function boardIssues({ github, token, board }, since) {
  const cards = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { node } = await github.graphql(token, BOARD_ITEMS, { board, after });
    if (!node?.items) throw notFound();
    for (const { content } of node.items.nodes) {
      // A draft or a pull request on the board has no such fields.
      if (!content?.repository || (content.closedAt && content.closedAt < since)) continue;
      cards.push(boardCard({ ...content, reason: content.stateReason, repository: content.repository.nameWithOwner, milestone: content.milestone?.title }));
    }
    if (!node.items.pageInfo.hasNextPage) return { cards, more: false };
    after = node.items.pageInfo.endCursor;
  }
  return { cards, more: true };
}

/**
 * The tools, each `(context, args)`, where `context` is `{ github, token, board, repo() }`: `board` the board's id for a board
 * link, `repo()` the repository the link's issues are in.
 */
const TOOLS = {
  /** The cards a plan compares its own with: the open ones and those closed since `since` (ISO). */
  async board({ github, token, board, repo }, { since }) {
    const from = text(since, 40);
    if (board) {
      const { cards, more } = await boardIssues({ github, token, board }, from);
      const milestones = [...new Set(cards.map((card) => card.milestone).filter(Boolean))].map((name) => ({ name }));
      return { cards, more, labels: [], milestones };
    }
    const found = await repo();
    const at = `/repos/${found.full_name}`;
    const read = (query) => every((page) => github.get(token, `${at}/issues?${query}&per_page=${PAGE}&page=${page}`));
    const [open, closed, labels, milestones] = await Promise.all([
      read("state=open&sort=updated&direction=desc"),
      read(`state=closed&sort=updated&direction=desc&since=${encodeURIComponent(from)}`),
      every((page) => github.get(token, `${at}/labels?per_page=${PAGE}&page=${page}`)),
      every((page) => github.get(token, `${at}/milestones?state=all&per_page=${PAGE}&page=${page}`)),
    ]);
    const cards = [...open.items, ...closed.items]
      .filter((issue) => !issue.pull_request && !(issue.closed_at && issue.closed_at < from))
      .map((issue) => boardCard({ ...issue, reason: issue.state_reason, url: issue.html_url, updatedAt: issue.updated_at, closedAt: issue.closed_at, repository: found.full_name, milestone: issue.milestone?.title }));
    return { cards, more: open.more || closed.more, labels: labels.items.map(({ id, name }) => ({ id: String(id), name })), milestones: milestones.items.map(({ title }) => ({ name: title })) };
  },
  /** What the person can do there: its labels and milestones, whether the App may write issues, and how many calls are left. */
  async info({ github, token, board, repo }) {
    const found = await repo();
    const at = `/repos/${found.full_name}`;
    const [installations, labels, milestones, rate] = await Promise.all([
      github.get(token, `/user/installations?per_page=${PAGE}`),
      every((page) => github.get(token, `${at}/labels?per_page=${PAGE}&page=${page}`)),
      every((page) => github.get(token, `${at}/milestones?state=all&per_page=${PAGE}&page=${page}`)),
      github.get(token, "/rate_limit"),
    ]);
    const installation = installations.installations.find((each) => each.account?.login?.toLowerCase() === found.owner?.login?.toLowerCase());
    return {
      repositoryId: found.id,
      fullName: found.full_name,
      url: found.html_url,
      hasIssues: found.has_issues !== false,
      canTriage: Boolean(found.permissions?.triage || found.permissions?.push),
      issuesWrite: installation?.permissions?.issues === "write",
      labels: labels.items.map(({ id, name }) => ({ id: String(id), name })),
      milestones: milestones.items.map(milestoneOf),
      rate: { remaining: rate.resources?.core?.remaining ?? null, resetAt: rate.resources?.core?.reset ? rate.resources.core.reset * 1000 : null },
      ...(board ? { board: { id: board, writable: installation?.permissions?.organization_projects === "write" } } : {}),
    };
  },
  /** The issues made or changed since `since` (ISO), newest made first, pull requests left out. */
  async issues({ github, token, repo }, { since }) {
    const found = await repo();
    const query = new URLSearchParams({ state: "all", sort: "created", direction: "desc", per_page: String(PAGE), ...(since ? { since: text(since, 40) } : {}) });
    const { items, more } = await every((page) => github.get(token, `/repos/${found.full_name}/issues?${query}&page=${page}`));
    return { issues: items.filter((issue) => !issue.pull_request).map(issueOf), more };
  },
  async issue({ github, token, repo }, args) {
    const found = await repo();
    const at = `/repos/${found.full_name}/issues/${number(args.number)}`;
    const issue = await github.get(token, at);
    const [comments, blockedBy] = await Promise.all([
      issue.comments ? github.get(token, `${at}/comments?per_page=${PAGE}`) : [],
      github.get(token, `${at}/dependencies/blocked_by?per_page=${PAGE}`).catch((error) => {
        if (error.status === 404) return [];
        throw error;
      }),
    ]);
    return {
      issue: issueOf(issue),
      comments: comments.map(({ id, body, user }) => ({ id, body: body ?? "", user: user?.login ?? null })),
      blockedBy: blockedBy.map((each) => each.id),
    };
  },
  async createIssue({ github, token, repo }, { title, body, labels, milestone }) {
    const found = await repo();
    const issue = await github.send(token, "POST", `/repos/${found.full_name}/issues`, {
      title: text(title, 256),
      body: text(body, 65_000),
      ...(Array.isArray(labels) && labels.length ? { labels: labels.map((label) => text(label, 100)) } : {}),
      ...(milestone ? { milestone: number(milestone) } : {}),
    });
    return { issue: issueOf(issue) };
  },
  /** Only the fields given change: a body is never replaced, and only an issue the plan made is closed. */
  async updateIssue({ github, token, repo }, args) {
    const found = await repo();
    const at = `/repos/${found.full_name}/issues/${number(args.number)}`;
    const change = {};
    if (args.labels) change.labels = args.labels.map((label) => text(label, 100));
    if (args.milestone) change.milestone = number(args.milestone);
    if (args.state === "closed") {
      ownOf(args.plan, (await github.get(token, at)).body);
      Object.assign(change, { state: "closed", state_reason: "not_planned" });
    }
    const issue = await github.send(token, "PATCH", at, change);
    return { issue: issueOf(issue) };
  },
  async comment({ github, token, repo }, args) {
    const found = await repo();
    const made = await github.send(token, "POST", `/repos/${found.full_name}/issues/${number(args.number)}/comments`, { body: text(args.body, 65_000) });
    return { id: made.id };
  },
  async createMilestone({ github, token, repo }, { title, description }) {
    const found = await repo();
    return { milestone: milestoneOf(await github.send(token, "POST", `/repos/${found.full_name}/milestones`, { title: text(title, 256), description: text(description, 2000) })) };
  },
  /** How many issues and pull requests a milestone holds, closed ones too. */
  async milestone({ github, token, repo }, args) {
    const found = await repo();
    const one = await github.get(token, `/repos/${found.full_name}/milestones/${number(args.number)}`);
    return { issues: (one.open_issues ?? 0) + (one.closed_issues ?? 0) };
  },
  async closeMilestone({ github, token, repo }, args) {
    const found = await repo();
    const at = `/repos/${found.full_name}/milestones/${number(args.number)}`;
    ownOf(args.plan, (await github.get(token, at)).description);
    return { milestone: milestoneOf(await github.send(token, "PATCH", at, { state: "closed" })) };
  },
  /** Issue `number` waits for the issue of id `blockedBy`. */
  async block({ github, token, repo }, args) {
    const found = await repo();
    await github.send(token, "POST", `/repos/${found.full_name}/issues/${number(args.number)}/dependencies/blocked_by`, { issue_id: number(args.blockedBy) });
    return {};
  },
  async addToBoard({ github, token, board }, { nodeId }) {
    if (!board) throw fail("that link is no board");
    // Adding an item twice answers the item already there.
    await github.graphql(token, "mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }", { project: board, content: text(nodeId, 200) });
    return {};
  },
};

/**
 * @param {object} deps
 * @param {ReturnType<import("./github-accounts.mjs").createGitHubAccounts>} deps.accounts
 * @param {(userId: string) => Promise<{ userId: string } | null>} deps.person
 * @param {{ list(userId: string): Promise<{ id: string, repositories: object[] }[]> }} deps.records
 * @param {Record<string, (context: object, args: object) => Promise<object>>} [deps.tools]
 */
export function createGitHubTracker({ accounts, person, records, tools = TOOLS }) {
  const github = accounts.github;

  return async function call(caller, { id, project, tool, args = {} } = {}) {
    // A plan's service acts for the person; a chat or a machine never does.
    if (caller.voice || caller.machine) throw notFound();
    const member = await person(caller.userId);
    const theirs = member && (await records.list(member.userId)).find((each) => each.id === project);
    if (!theirs) throw notFound();
    if (!Object.hasOwn(tools, tool)) throw fail(`a plan does not use ${String(tool).slice(0, 40)}`);
    const issues = ISSUES_ID.exec(id ?? "");
    const board = !issues && BOARD_ID.test(id ?? "") ? id : null;
    /* A board holds several repositories' issues: the one a call names, if the project still links it, else the first. */
    const wanted = Number(args?.repository) || null;
    const repositoryId = issues ? Number(issues[1]) : board ? theirs.repositories.find((each) => each.state !== "paused" && (!wanted || each.repositoryId === wanted))?.repositoryId : undefined;
    if (!issues && !board) throw notFound();
    const account = await accounts.tokenFor(member.userId);
    if (!account) throw fail("Sign in to GitHub first.", "sign_in", 409);
    const { token } = account;
    let found;
    const repo = async () => {
      if (!repositoryId) throw fail("Link a repository to the project: a board holds the issues of repositories.", "no_repository");
      found ??= await github.get(token, `/repositories/${repositoryId}`);
      return found;
    };
    try {
      return await tools[tool]({ github, token, board, repo }, args && typeof args === "object" ? args : {});
    } catch (error) {
      if (error instanceof ChangeError) throw error;
      if (error.status === 401) {
        await accounts.refused(member.userId);
        throw fail("Sign in to GitHub first.", "sign_in", 409);
      }
      if (error.rateLimited) throw Object.assign(fail("GitHub asks to wait before going on.", "rate_limited", 429), { resetAt: error.resetAt });
      if (error.status === 403) throw fail(error.message, "forbidden", 403);
      if (error.status === 404 || error.status === 410) throw notFound();
      if (error.status === 422) throw fail(error.message, "refused");
      throw fail("GitHub did not answer. Try again in a moment.", "unavailable", 502);
    }
  };
}
