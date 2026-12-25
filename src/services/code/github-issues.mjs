// GitHub Issues as a tracker (`tracker.mjs` is the contract), through a GitHub App of the installation's: a card is an issue, `owner/name#12`, delegated by
// the label `vera`. GitHub has no agent session, so one comment of the issue is the session and each activity rewrites it. What this service wrote is found
// again by a marker in it, and only in what the App itself posted: anybody can type a marker.
import { TrackerError } from "./tracker.mjs";

/** The label that delegates an issue; taking it off takes the work back. */
export const LABEL = "vera";
const TIMEOUT_MS = 15_000;
/** An installation token lasts an hour; it is asked for again before that. */
const TOKEN_KEPT_MS = 50 * 60_000;
const MAX_PAGES = 10;
const STATUS = "<!-- vera:status -->";
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const marker = (kind, id) => `<!-- vera:${kind} ${id} -->`;
/** The repository GitHub says an issue is of, in its own spelling: a configuration may write it in another case. */
const repoOf = (of, repo) => of.repository_url?.split("/").slice(-2).join("/") ?? repo;
/** What a ready issue is read with: what the queue shows of it, who added its labels and who changed its words. */
const READY =
  "number title body createdAt lastEditedAt editor { login } labels(first: 50) { nodes { name } } assignees(first: 20) { nodes { login } } userContentEdits(first: 50) { nodes { editedAt editor { login } } } timelineItems(last: 100, itemTypes: [LABELED_EVENT, RENAMED_TITLE_EVENT]) { nodes { __typename ... on LabeledEvent { createdAt label { name } actor { login } } ... on RenamedTitleEvent { createdAt actor { login } } } }";

/**
 * A ready issue as GraphQL gives it. `readyBy` is who last added the ready label, `editedBy` who changed the title or body after that, and
 * `takenBefore` whether the label that delegates was added after it: by Vera herself, or by somebody who since took it off.
 */
function readyIssue(of, repo, readyLabel) {
  const events = of.timelineItems.nodes;
  const lastLabelled = (name) => events.reduce((found, each) => (each.__typename === "LabeledEvent" && each.label.name.toLowerCase() === name.toLowerCase() && !(found?.createdAt > each.createdAt) ? each : found), null);
  const ready = lastLabelled(readyLabel);
  const since = ready?.createdAt ?? "";
  const changes = [
    ...events.filter((each) => each.__typename === "RenamedTitleEvent").map((each) => [each.createdAt, each.actor]),
    ...of.userContentEdits.nodes.map((each) => [each.editedAt, each.editor]),
    [of.lastEditedAt, of.editor],
  ];
  const labels = of.labels.nodes.map(({ name }) => ({ name, group: null }));
  return {
    id: cardIdOf(repo, of.number),
    identifier: identifierOf(repo, of.number),
    teamKey: repo,
    title: of.title,
    words: { title: of.title, description: of.body ?? "" },
    delegated: labels.some(({ name }) => name === LABEL),
    closed: false,
    canceled: false,
    labels,
    assignees: of.assignees.nodes.map(({ login }) => login),
    priority: 0,
    createdAt: of.createdAt,
    readyBy: ready?.actor?.login ?? null,
    editedBy: changes.filter(([at]) => at && at > since).map(([, who]) => who?.login ?? null),
    takenBefore: (lastLabelled(LABEL)?.createdAt ?? "") > since,
  };
}

/** `{ repo, number }` of a card's id. */
export function issueOf(id) {
  const [, repo, number] = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(id) ?? [];
  if (!repo) throw new TrackerError("permanent", `${id} is not an issue of GitHub`);
  return { repo, number: Number(number) };
}
export const cardIdOf = (repo, number) => `${repo}#${number}`;
export const identifierOf = (repo, number) => `${repo.split("/")[1]}#${number}`;

/**
 * @param {object} args
 * @param {ReturnType<typeof import("./github-app.mjs").createGitHubApp>} args.app
 * @param {string[]} [args.delegators] - the logins of who may start work: their comments reach a run whoever they are to the repository.
 * @param {typeof fetch} [args.fetch]
 */
export function createGitHubIssues({ app, delegators = [], fetch: send = fetch, url = "https://api.github.com", now = Date.now }) {
  const tokens = new Map();
  let self = null;

  const listed = new Set(delegators.map((login) => login.toLowerCase()));
  /** Whose words a run may read: who may start work, and who the repository trusts. On a public one anybody can comment. */
  const trusted = (comment) => listed.has(comment.user?.login?.toLowerCase()) || TRUSTED.has(comment.author_association);

  const failure = (error) => {
    if (error instanceof TrackerError) return error;
    const { status, message } = error;
    if (status === 401 || status === 403) return new TrackerError("auth", message);
    if (status === 404 || status === 410 || status === 422) return new TrackerError("permanent", message);
    return new TrackerError("transient", `GitHub was not reached: ${message}`);
  };

  /** Who the App is: its id and the name its comments and issues are posted under. */
  async function itself() {
    try {
      return (self ??= await app.itself());
    } catch (error) {
      throw failure(error);
    }
  }

  async function tokenOf(repo) {
    const kept = tokens.get(repo);
    if (kept && now() - kept.at < TOKEN_KEPT_MS) return kept.token;
    try {
      const token = await app.issueToken(repo);
      tokens.set(repo, { token, at: now() });
      return token;
    } catch (error) {
      throw failure(error);
    }
  }

  async function call(repo, method, path, body) {
    const token = await tokenOf(repo);
    let res;
    let data;
    try {
      res = await send(`${url}${path}`, {
        method,
        // A transferred issue answers with another one's address: followed, it would be read and written as this one.
        redirect: "manual",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      data = await res.json().catch(() => null);
    } catch (error) {
      throw new TrackerError("transient", `GitHub was not reached: ${error.message}`);
    }
    if (res.ok && data !== null) return data;
    const reason = `GitHub answered ${res.status}: ${data?.message ?? "no reason"}`;
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const after = Number(res.headers.get("retry-after"));
    if (res.status === 429 || (res.status === 403 && (after || res.headers.get("x-ratelimit-remaining") === "0"))) {
      throw new TrackerError("rate-limited", reason, { resetAt: after ? now() + after * 1000 : reset * 1000 || now() + 60_000 });
    }
    if (res.status >= 300 && res.status < 400) throw new TrackerError("permanent", `${reason}: the issue has moved`);
    if (res.status === 401) tokens.delete(repo);
    throw failure({ status: res.ok ? 500 : res.status, message: reason });
  }

  /** One query of GraphQL, for what the REST API would take several requests an issue to say. */
  async function graphql(repo, query, variables) {
    const { data, errors } = await call(repo, "POST", "/graphql", { query, variables });
    if (errors?.length || !data?.repository) {
      const why = errors?.[0]?.message ?? "no repository";
      throw new TrackerError(errors?.[0]?.type === "RATE_LIMITED" ? "rate-limited" : "transient", `GitHub did not answer: ${why}`);
    }
    return data.repository;
  }
  const nameOf = (repo) => {
    const [owner, name] = repo.split("/");
    return { owner, name };
  };

  /** The comments of an issue, oldest first, up to a thousand. */
  async function comments(repo, number) {
    const all = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const some = await call(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
      all.push(...some);
      if (some.length < 100) break;
    }
    return all;
  }

  /** The App's own comment holding `mark`, or undefined. */
  async function own(repo, number, mark) {
    const { id } = await itself();
    return (await comments(repo, number)).find((comment) => comment.performed_via_github_app?.id === id && comment.body.includes(mark));
  }

  async function issue(repo, number) {
    const of = await call(repo, "GET", `/repos/${repo}/issues/${number}`);
    if (of.number !== number || (of.repository_url && !of.repository_url.toLowerCase().endsWith(`/repos/${repo}`.toLowerCase()))) throw new TrackerError("permanent", `${cardIdOf(repo, number)} has moved`);
    return of;
  }
  const labelNames = (of) => of.labels.map((label) => label.name);
  /** What the service reads of an issue. */
  const cardOf = (of) => ({
    title: of.title,
    delegated: labelNames(of).includes(LABEL),
    closed: of.state === "closed",
    canceled: of.state === "closed" && of.state_reason !== "completed",
    labels: of.labels.map(({ name }) => ({ name, group: null })),
    assignees: (of.assignees ?? []).map(({ login }) => login),
    priority: 0,
    createdAt: of.created_at,
  });

  /** The open issues GitHub says block this one, of whatever repository. */
  async function blockersOf(repo, number) {
    const some = await call(repo, "GET", `/repos/${repo}/issues/${number}/dependencies/blocked_by?per_page=100`);
    return some
      .filter((of) => of.state === "open")
      .map((of) => {
        const at = repoOf(of, repo);
        return { id: cardIdOf(at, of.number), identifier: identifierOf(at, of.number) };
      });
  }

  /** A comment under `id`, posted once however often it is asked. */
  async function post(card, id, body) {
    const { repo, number } = issueOf(card);
    const mark = marker("comment", id);
    if (await own(repo, number, mark)) return;
    await call(repo, "POST", `/repos/${repo}/issues/${number}/comments`, { body: `${body}\n\n${mark}` });
  }

  const WRITES = {
    comment: ({ card, id, body }) => post(card, id, body),
    /** The issue's one status comment says the latest thing. */
    async activity({ card, content }) {
      const { repo, number } = issueOf(card);
      const body = `${content.body ?? [content.action, content.parameter].filter(Boolean).join(" ")}\n\n${STATUS}`;
      const status = await own(repo, number, STATUS);
      if (status) await call(repo, "PATCH", `/repos/${repo}/issues/comments/${status.id}`, { body });
      else await call(repo, "POST", `/repos/${repo}/issues/${number}/comments`, { body });
    },
    link: ({ card, id, url: address, title }) => post(card, id, `[${title}](${address})`),
    relate: ({ card, id, other }) => post(card, id, `Related: ${other}`),
    async state({ card }) {
      const { repo, number } = issueOf(card);
      await call(repo, "PATCH", `/repos/${repo}/issues/${number}`, { state: "closed", state_reason: "completed" });
    },
    archive: () => {},
  };

  return {
    /** A merged pull request finishes an issue here: nothing else moves it. */
    closesOnMerge: true,
    write: (entry) => WRITES[entry.kind](entry),

    async exists({ card, id }) {
      const { repo, number } = issueOf(card);
      return Boolean(await own(repo, number, marker("comment", id)));
    },

    async check() {
      self = null;
      await itself();
    },

    async readCard(card) {
      const { repo, number } = issueOf(card);
      let of;
      try {
        of = await issue(repo, number);
      } catch (error) {
        // Moved or deleted: the card is over, and nothing more is read of where it went.
        if (error.kind !== "permanent") throw error;
        return { delegated: false, closed: true, canceled: true, priority: 0, createdAt: new Date(now()).toISOString() };
      }
      // The issue says how many open ones block it (`blocked_by`; `total_blocked_by` counts the closed too), so the list is asked for only
      // where one does.
      const dependencies = of.issue_dependencies_summary;
      const blocked = dependencies ? { blockedBy: dependencies.blocked_by ? await blockersOf(repo, number) : [] } : {};
      return { ...cardOf(of), ...blocked };
    },

    /**
     * The open issues of the projects' repositories with the label each names for ready ones, the first hundred of each, in one query a
     * repository. What blocks one is not asked here: the queue reads it before a choice.
     */
    async readyCards(projects) {
      const cards = [];
      let complete = true;
      for (const project of projects) {
        for (const { repo } of project.repos) {
          const found = await graphql(repo, `query($owner: String!, $name: String!, $label: String!) { repository(owner: $owner, name: $name) { nameWithOwner issues(states: OPEN, labels: [$label], first: 100, orderBy: { field: CREATED_AT, direction: ASC }) { pageInfo { hasNextPage } nodes { ${READY} } } } }`, { ...nameOf(repo), label: project.readyLabel });
          if (found.issues.pageInfo.hasNextPage) complete = false;
          cards.push(...found.issues.nodes.map((of) => readyIssue(of, found.nameWithOwner, project.readyLabel)));
        }
      }
      return { cards, complete };
    },

    /** The same for one issue, read again before it is taken. */
    async vet(card, { readyLabel }) {
      const { repo, number } = issueOf(card);
      const found = await graphql(repo, `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { nameWithOwner issue(number: $number) { ${READY} } } }`, { ...nameOf(repo), number });
      return readyIssue(found.issue, found.nameWithOwner, readyLabel);
    },

    async giveBack(card) {
      const { repo, number } = issueOf(card);
      await call(repo, "DELETE", `/repos/${repo}/issues/${number}/labels/${LABEL}`);
    },

    /** Delegates the issue to the App as a person does, by the label; its status comment is the session. */
    async take(card) {
      const { repo, number } = issueOf(card);
      await call(repo, "POST", `/repos/${repo}/issues/${number}/labels`, { labels: [LABEL] });
      return { sessionId: card };
    },

    async describeCard(card) {
      const { repo, number } = issueOf(card);
      const { id } = await itself();
      const of = await issue(repo, number);
      const said = (await comments(repo, number)).filter((comment) => comment.performed_via_github_app?.id !== id && trusted(comment)).slice(-30);
      return { id: identifierOf(repo, number), title: of.title, description: of.body ?? "", url: of.html_url, state: of.state, comments: said.map((comment) => ({ body: comment.body, createdAt: comment.created_at, by: comment.user?.login ?? null })) };
    },

    async readSource(card) {
      const { repo, number } = issueOf(card);
      const of = await issue(repo, number);
      const { private: hidden } = await call(repo, "GET", `/repos/${repo}`);
      const all = await call(repo, "GET", `/repos/${repo}/labels?per_page=100`);
      return {
        identifier: identifierOf(repo, number),
        url: of.html_url,
        // What is filed here anybody reads (`findings.mjs`).
        public: hidden === false,
        teamId: repo,
        estimates: false,
        projectId: null,
        milestoneId: null,
        labels: [],
        // The label that delegates is never one a new issue takes.
        teamLabels: all.filter((label) => label.name !== LABEL).map((label) => ({ id: label.name, name: label.name, group: null })),
      };
    },

    async searchIssues({ teamId: repo, title }) {
      const words = title.replace(/[^\p{L}\p{N} ]+/gu, " ").trim().slice(0, 200);
      const found = await call(repo, "GET", `/search/issues?per_page=20&q=${encodeURIComponent(`repo:${repo} is:issue is:open in:title ${words}`)}`);
      return found.items.map((of) => ({ id: cardIdOf(repoOf(of, repo), of.number), identifier: identifierOf(repoOf(of, repo), of.number), title: of.title, url: of.html_url }));
    },

    /** Creates the issue marked with `id`, or answers the one already so marked, looked for in the App's latest hundred. */
    async createIssue({ id, teamId: repo, title, description, labelIds = [] }) {
      const { slug } = await itself();
      const mark = marker("card", id);
      const latest = await call(repo, "GET", `/repos/${repo}/issues?state=all&creator=${encodeURIComponent(`${slug}[bot]`)}&sort=created&direction=desc&per_page=100`);
      const made = latest.find((of) => of.body?.includes(mark)) ?? (await call(repo, "POST", `/repos/${repo}/issues`, { title, body: `${description}\n\n${mark}`, labels: labelIds }));
      return { id: cardIdOf(repoOf(made, repo), made.number), identifier: identifierOf(repoOf(made, repo), made.number), title: made.title, url: made.html_url };
    },

    async unarchived() {
      return { total: 0, closed: [] };
    },
  };
}
