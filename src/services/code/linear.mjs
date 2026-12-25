// The Linear adapter (`tracker.mjs` is the contract). The token is read from its file on every request, so a new one applies without a restart.
import { linearIssues } from "./linear-issues.mjs";
import { TrackerError } from "./tracker.mjs";

export const LINEAR_URL = "https://api.linear.app/graphql";
const TIMEOUT_MS = 15_000;
const CLOSED = new Set(["completed", "canceled", "duplicate"]);
/**
 * How many cards one request reads. Measured on Linear: the query below for 25 cards costs 181 points (`x-complexity`), of the 3,000,000
 * points and 2,500 requests an hour allowed.
 */
const READ_AT_ONCE = 25;
/** How many pages of ready cards one look reads. */
const READY_PAGES = 4;
export const OPEN_SESSIONS = new Set(["pending", "active", "awaitingInput"]);
/**
 * What a card is read with. A `blocks` relation in `inverseRelations` is one whose `issue` blocks this card. `prioritySortOrder` is the
 * card's place within its priority, which dragging in a board ordered by priority changes; `sortOrder` orders other lists.
 */
const CARD = "id title priority createdAt archivedAt dueDate prioritySortOrder delegate { id } assignee { email } team { id key } state { type name } inverseRelations(first: 50) { nodes { type issue { id identifier archivedAt state { type } } } }";
const LABELS = "labels(first: 50) { nodes { name parent { name } } }";
/** The same for a page of ready cards, where each label counts against the request's points. */
const FEW_LABELS = LABELS.replace("50", "20");

const finished = (issue) => Boolean(issue.archivedAt) || CLOSED.has(issue.state.type);
const cardOf = (issue, viewer) => ({
  ...(issue.title ? { title: issue.title } : {}),
  delegated: issue.delegate?.id === viewer.id,
  otherDelegate: Boolean(issue.delegate) && issue.delegate.id !== viewer.id,
  assignees: issue.assignee ? [issue.assignee.email] : [],
  ...(issue.team ? { teamKey: issue.team.key } : {}),
  // Todo, in Linear's words: not in the backlog, not in triage, not started.
  ready: issue.state.type === "unstarted" && !issue.archivedAt,
  ...(issue.state.name ? { state: issue.state.name } : {}),
  closed: finished(issue),
  canceled: issue.state.type === "canceled" || issue.state.type === "duplicate",
  priority: issue.priority,
  createdAt: issue.createdAt,
  due: issue.dueDate,
  position: issue.prioritySortOrder,
  blockedBy: issue.inverseRelations.nodes.filter((relation) => relation.type === "blocks" && !finished(relation.issue)).map((relation) => ({ id: relation.issue.id, identifier: relation.issue.identifier })),
});

const labelsOf = (issue) => issue.labels.nodes.map(({ name, parent }) => ({ name, group: parent?.name ?? null }));

/** A personal API key goes as it is; an OAuth app's token is a bearer. */
const authorization = (token) => (token.startsWith("lin_api_") ? token : `Bearer ${token}`);

export function createLinear({ token, fetch: send = fetch, url = LINEAR_URL }) {
  async function call(query, variables = {}) {
    let res;
    let body;
    try {
      res = await send(url, { method: "POST", headers: { "content-type": "application/json", authorization: authorization(token()) }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      // A body that does not arrive whole says nothing about what Linear did: only a success with its data counts as one.
      body = await res.json().catch(() => null);
    } catch (error) {
      throw new TrackerError("transient", `Linear was not reached: ${error.message}`);
    }
    const [error] = body?.errors ?? [];
    if (res.ok && !error) {
      if (body?.data) return body.data;
      throw new TrackerError("transient", "Linear's answer could not be read");
    }
    const code = error?.extensions?.code;
    const message = error?.message ?? `Linear answered ${res.status}`;
    if (res.status === 429 || code === "RATELIMITED") {
      const reset = Number(res.headers.get("x-ratelimit-requests-reset"));
      throw new TrackerError("rate-limited", message, { resetAt: reset || Date.now() + 60_000 });
    }
    if (res.status === 401 || res.status === 403 || code === "AUTHENTICATION_ERROR") throw new TrackerError("auth", message);
    // Dropped for good only when Linear says the request itself is wrong: an error of its own inside a 200 is tried again.
    const refused = (res.status >= 400 && res.status < 500) || error?.extensions?.userError === true || code === "INPUT_ERROR";
    throw new TrackerError(refused ? "permanent" : "transient", message);
  }

  const issues = linearIssues(call);
  const WRITES = {
    relate: issues.relate,
    comment: ({ id, card, body }) => call("mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }", { input: { id, issueId: card, body } }),
    activity: ({ id, sessionId, content, ephemeral }) => call("mutation($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }", { input: { id, agentSessionId: sessionId, content, ephemeral } }),
    state: ({ card, stateId }) => call("mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: card, input: { stateId } }),
    // Linear keeps one attachment per address of an issue, so a second try changes nothing.
    link: ({ card, url: address, title }) => call("mutation($input: AttachmentCreateInput!) { attachmentCreate(input: $input) { success } }", { input: { issueId: card, url: address, title } }),
    archive: ({ card }) => call("mutation($id: String!) { issueArchive(id: $id) { success } }", { id: card }),
  };
  const LOOKUPS = { comment: "query($id: ID!) { found: comments(filter: { id: { eq: $id } }) { nodes { id } } }", activity: "query($id: ID!) { found: agentActivities(filter: { id: { eq: $id } }) { nodes { id } } }" };

  return {
    /** A query or mutation of Linear's own, with the errors sorted as every other call's. */
    call,
    readSource: issues.readSource,
    searchIssues: issues.searchIssues,
    createIssue: issues.createIssue,
    write: (entry) => WRITES[entry.kind](entry),

    /** Resolves when the token still works. */
    async check() {
      await call("query { viewer { id } }");
    },

    async exists({ kind, id }) {
      return (await call(LOOKUPS[kind], { id })).found.nodes.length > 0;
    },

    async readCard(cardId) {
      const { issue, viewer } = await call(`query($id: String!) { viewer { id } issue(id: $id) { ${CARD} ${LABELS} } }`, { id: cardId });
      return { ...cardOf(issue, viewer), labels: labelsOf(issue) };
    },

    /** Every card of the projects' teams in a state of the kind "unstarted"; `complete` false where there were more than are read. */
    async readyCards(projects) {
      // A project with no team takes the cards of the teams no other names, so then no team narrows the search.
      const teams = projects.every((project) => project.team) ? { team: { key: { in: projects.map((project) => project.team) } } } : {};
      const filter = { state: { type: { eq: "unstarted" } }, ...teams };
      const cards = [];
      let after = null;
      for (let page = 0; page < READY_PAGES; page += 1) {
        const { issues, viewer } = await call(`query($filter: IssueFilter, $after: String) { viewer { id } issues(first: ${READ_AT_ONCE}, after: $after, filter: $filter) { nodes { ${CARD} ${FEW_LABELS} identifier } pageInfo { hasNextPage endCursor } } }`, { filter, after });
        for (const issue of issues.nodes) cards.push({ ...cardOf(issue, viewer), id: issue.id, identifier: issue.identifier, team: issue.team.id, labels: labelsOf(issue) });
        if (!issues.pageInfo.hasNextPage) return { cards, complete: true };
        after = issues.pageInfo.endCursor;
      }
      return { cards, complete: false };
    },

    /**
     * Whether the card was delegated to the app since it last entered the state it is in: it had it there, whatever became of that. When it
     * entered is read from its spans of state, which a move away and back starts anew; its history may fold such a move into an older entry.
     */
    async vet(cardId) {
      // Both ends of the history, so the latest entries are among them whichever way Linear orders it.
      const page = "nodes { createdAt toDelegate { id } }";
      const { issue, viewer } = await call(`query($id: String!) { viewer { id } issue(id: $id) { stateHistory(last: 1) { nodes { startedAt } } newest: history(first: 50) { ${page} } oldest: history(last: 50) { ${page} } } }`, { id: cardId });
      const entered = issue.stateHistory.nodes.at(-1)?.startedAt ?? "";
      return { takenBefore: [...issue.newest.nodes, ...issue.oldest.nodes].some(({ createdAt, toDelegate }) => toDelegate?.id === viewer.id && createdAt >= entered) };
    },

    /** Removes the delegation, where it is the app's: somebody else's is left. */
    async giveBack(cardId) {
      const { issue, viewer } = await call("query($id: String!) { viewer { id } issue(id: $id) { delegate { id } } }", { id: cardId });
      if (issue.delegate?.id !== viewer.id) return;
      await call("mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: cardId, input: { delegateId: null } });
    },

    /** Delegates the card to the app itself, in the session that is open on it or a new one. */
    async take(cardId) {
      const { viewer } = await call("query { viewer { id } }");
      await call("mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }", { id: cardId, input: { delegateId: viewer.id } });
      try {
        // Looked for after the delegation, so one Linear made for it is used.
        const { agentSessions } = await call("query { agentSessions(first: 50) { nodes { id status appUser { id } issue { id } } } }");
        const open = agentSessions.nodes.find((session) => session.appUser.id === viewer.id && session.issue?.id === cardId && OPEN_SESSIONS.has(session.status));
        if (open) return { sessionId: open.id };
        const data = await call("mutation($input: AgentSessionCreateOnIssue!) { agentSessionCreateOnIssue(input: $input) { agentSession { id } } }", { input: { issueId: cardId } });
        return { sessionId: data.agentSessionCreateOnIssue.agentSession.id };
      } catch (error) {
        // The card is delegated by now.
        throw Object.assign(error, { written: true });
      }
    },

    /** Many cards at once, by id; one Linear does not give back is left out. */
    async readCards(cardIds) {
      const cards = new Map();
      for (let from = 0; from < cardIds.length; from += READ_AT_ONCE) {
        const { issues, viewer } = await call(`query($ids: [ID!]!) { viewer { id } issues(first: ${READ_AT_ONCE}, includeArchived: true, filter: { id: { in: $ids } }) { nodes { ${CARD} } } }`, { ids: cardIds.slice(from, from + READ_AT_ONCE) });
        for (const issue of issues.nodes) cards.set(issue.id, cardOf(issue, viewer));
      }
      return cards;
    },

    /** What a run reads of its own card. */
    async describeCard(cardId) {
      const { issue } = await call("query($id: String!) { issue(id: $id) { identifier title description url state { name } comments(last: 30) { nodes { body createdAt user { name guest } } } } }", { id: cardId });
      return { id: issue.identifier, title: issue.title, description: issue.description, url: issue.url, state: issue.state.name, // A guest of the workspace, or somebody outside it whose words a sync brought in, is not somebody a run takes words from.
      comments: issue.comments.nodes.filter(({ user }) => user && !user.guest).map(({ body, createdAt, user }) => ({ body, createdAt, by: user.name })) };
    },

    async unarchived() {
      let total = 0;
      const closed = [];
      let after = null;
      do {
        const { issues } = await call("query($after: String) { issues(first: 250, after: $after) { nodes { id completedAt canceledAt } pageInfo { hasNextPage endCursor } } }", { after });
        total += issues.nodes.length;
        for (const { id, completedAt, canceledAt } of issues.nodes) if (completedAt || canceledAt) closed.push({ id, closedAt: completedAt ?? canceledAt });
        after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
      } while (after);
      return { total, closed };
    },
  };
}
