// The Linear of the code proof: the OAuth token endpoint, the GraphQL answers the adapter reads and writes (`src/services/code/linear.mjs`,
// `linear-issues.mjs`, `linear-intake.mjs`, `linear-app.mjs`), and the webhooks of a delegation, in the shapes measured on the real one
// (`src/services/code/fixtures/linear/`). It knows the queries by their root field, so a query Linear would refuse is not caught here: the real Linear is what proves that.
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:https";

export const APP_USER = "11111111-1111-4111-8111-111111111111";
export const TEAM = { id: "22222222-2222-4222-8222-222222222222", key: "APP", name: "App" };
/** The team of the proof's second project, the one that needs a browser. */
const WEB = { id: "22222222-2222-4222-8222-000000000002", key: "WEB", name: "Web" };
const teamOf = (id) => (id === WEB.id ? WEB : TEAM);
const WORKFLOW = { todo: { id: "33333333-0000-4000-8000-000000000001", name: "Todo", type: "unstarted" }, canceled: { id: "33333333-0000-4000-8000-000000000002", name: "Canceled", type: "canceled" }, rework: { id: "33333333-0000-4000-8000-000000000003", name: "Rework", type: "started" } };
const LABELS = ["bug", "feature", "improvement", "debt"].map((name, i) => ({ id: `44444444-0000-4000-8000-00000000000${i}`, name, parent: null }));
const OPEN = new Set(["unstarted", "started", "backlog", "triage"]);

const refusal = (message) => ({ errors: [{ message, extensions: { code: "INPUT_ERROR", userError: true } }] });

/**
 * @param {{ webhookSecret: string, owner: string, stranger: string, fixture: string, webhookUrl: string, ca?: string }} args
 *   `fixture` is the measured delegation webhook, whose shape every delegation sent here keeps.
 */
export function createLinearDouble({ webhookSecret, owner, stranger, fixture, webhookUrl, ca }) {
  const measured = JSON.parse(readFileSync(fixture, "utf8"));
  const users = { [owner]: { id: "55555555-0000-4000-8000-000000000001", name: "Owner", email: owner }, [stranger]: { id: "55555555-0000-4000-8000-000000000002", name: "Stranger", email: stranger } };
  const issues = new Map();
  const sessions = [];
  const activities = new Map();
  const comments = new Map();
  const attachments = [];
  const relations = [];
  const deliveries = new Map();
  const tokens = new Set();
  const requests = [];
  let counter = 0;

  const card = (id) => issues.get(id) ?? [...issues.values()].find((issue) => issue.identifier === id);

  function createIssue({ id = randomUUID(), title, description = "", priority = 2, teamId = TEAM.id, projectId = null, projectMilestoneId = null, labelIds = [], estimate = null }) {
    counter += 1;
    const issue = { id, identifier: `${teamOf(teamId).key}-${counter}`, title, description, priority, teamId, projectId, projectMilestoneId, labelIds, estimate, createdAt: new Date().toISOString(), delegate: null, state: WORKFLOW.todo, archivedAt: null };
    issues.set(id, issue);
    return issue;
  }
  const urlOf = (issue) => `https://linear.app/acme/issue/${issue.identifier}`;
  const full = (issue) => ({
    ...issue,
    url: urlOf(issue),
    delegate: issue.delegate,
    team: { id: issue.teamId, key: teamOf(issue.teamId).key, issueEstimationType: "notUsed" },
    project: issue.projectId ? { id: issue.projectId } : null,
    projectMilestone: issue.projectMilestoneId ? { id: issue.projectMilestoneId } : null,
    labels: { nodes: LABELS.filter((label) => issue.labelIds.includes(label.id)) },
    comments: { nodes: [...comments.values()].filter((c) => c.issueId === issue.id).map((c) => ({ body: c.body, createdAt: c.at, user: c.user ?? null })) },
  });

  /** The answer of one GraphQL request, by what it asks for. */
  function answer(query, variables) {
    const input = variables.input ?? {};
    const is = (word) => query.includes(word);
    if (is("agentSessionCreateOnIssue")) {
      const session = openSession(input.issueId, null);
      return { agentSessionCreateOnIssue: { agentSession: { id: session.id } } };
    }
    if (is("agentActivityCreate")) {
      if (activities.has(input.id)) return refusal(`Entity AgentActivity with id ${input.id} already exists`);
      activities.set(input.id, { id: input.id, sessionId: input.agentSessionId, content: input.content, ephemeral: Boolean(input.ephemeral), at: new Date().toISOString() });
      const session = sessions.find((s) => s.id === input.agentSessionId);
      if (session) session.status = input.content.type === "response" || input.content.type === "error" ? "complete" : input.content.type === "elicitation" ? "awaitingInput" : "active";
      return { agentActivityCreate: { success: true } };
    }
    if (is("commentCreate")) {
      if (comments.has(input.id)) return refusal(`Entity Comment with id ${input.id} already exists`);
      comments.set(input.id, { id: input.id, issueId: input.issueId, body: input.body, at: new Date().toISOString() });
      return { commentCreate: { success: true } };
    }
    if (is("issueCreate(")) {
      const made = createIssue(input);
      return { issueCreate: { success: true, issue: { id: made.id, identifier: made.identifier, title: made.title, url: urlOf(made) } } };
    }
    if (is("issueRelationCreate")) {
      relations.push(input);
      return { issueRelationCreate: { success: true } };
    }
    if (is("issueUpdate")) {
      const issue = card(variables.id);
      if (input.stateId) issue.state = Object.values(WORKFLOW).find((state) => state.id === input.stateId) ?? issue.state;
      return { issueUpdate: { success: true } };
    }
    if (is("attachmentCreate")) {
      attachments.push(input);
      return { attachmentCreate: { success: true } };
    }
    if (is("issueArchive")) {
      card(variables.id).archivedAt = new Date().toISOString();
      return { issueArchive: { success: true } };
    }
    if (is("searchIssues(")) {
      const words = new Set(String(variables.term).toLowerCase().split(/\W+/).filter((w) => w.length > 2));
      const nodes = [...issues.values()]
        .filter((issue) => OPEN.has(issue.state.type) && !issue.archivedAt && issue.title.toLowerCase().split(/\W+/).some((w) => words.has(w)))
        .map((issue) => ({ id: issue.id, identifier: issue.identifier, title: issue.title, url: urlOf(issue), archivedAt: issue.archivedAt, state: { type: issue.state.type } }));
      return { searchIssues: { nodes } };
    }
    if (is("issueLabels(")) return { issueLabels: { nodes: LABELS } };
    if (is("agentSessions(")) return { viewer: { id: APP_USER }, agentSessions: { nodes: sessions.map((s) => ({ id: s.id, status: s.status, createdAt: s.createdAt, appUser: { id: APP_USER }, issue: { id: s.issueId } })) } };
    if (is("agentActivities(filter")) return { found: { nodes: activities.has(variables.id) ? [{ id: variables.id }] : [] } };
    if (is("comments(filter")) return { found: { nodes: comments.has(variables.id) ? [{ id: variables.id }] : [] } };
    if (is("issues(filter")) {
      const found = issues.get(variables.id);
      return { issues: { nodes: found ? [{ id: found.id, identifier: found.identifier, title: found.title, url: urlOf(found) }] : [] } };
    }
    if (is("issues(first")) return { issues: { nodes: [...issues.values()].filter((i) => !i.archivedAt).map((i) => ({ id: i.id, completedAt: null, canceledAt: i.state.type === "canceled" ? new Date().toISOString() : null })), pageInfo: { hasNextPage: false, endCursor: null } } };
    if (is("issue(id")) {
      const issue = card(variables.id);
      if (!issue) return refusal("Entity not found: Issue");
      return { viewer: { id: APP_USER }, issue: full(issue) };
    }
    if (is("organization")) return { viewer: { id: APP_USER, name: "Vera" }, organization: { urlKey: "acme" } };
    if (is("viewer")) return { viewer: { id: APP_USER } };
    return refusal(`the double does not know the query: ${query.slice(0, 200)}`);
  }

  function openSession(issueId, email) {
    const session = { id: randomUUID(), issueId, status: "pending", createdAt: new Date().toISOString(), creator: email ? users[email] : null };
    sessions.push(session);
    return session;
  }

  /** Posts one webhook to the installation as Linear does: signed over the bytes, with the delivery id in a header. */
  function post(delivery, bytes, signature) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const req = request(webhookUrl, { method: "POST", ca: ca ? readFileSync(ca) : undefined, headers: { "content-type": "application/json", "content-length": bytes.length, "linear-delivery": delivery, "linear-event": "AgentSessionEvent", "linear-signature": signature } }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: text, ms: Date.now() - started }));
      });
      req.setTimeout(10_000, () => req.destroy(new Error("the webhook was not answered within 10 s")));
      req.on("error", reject);
      req.end(bytes);
    });
  }

  return {
    /** A new card (or `issueId` of one there) delegated to the app by `by`, whose webhook is sent now. */
    async delegate({ title, description, priority, by = owner, issueId, team }) {
      const issue = issueId ? card(issueId) : createIssue({ title, description, priority, ...(team === WEB.key ? { teamId: WEB.id } : {}) });
      issue.delegate = { id: APP_USER };
      const session = openSession(issue.id, by);
      const user = users[by];
      const delivery = randomUUID();
      const body = structuredClone(measured.body);
      const now = new Date().toISOString();
      Object.assign(body, { appUserId: APP_USER, createdAt: now, webhookTimestamp: Date.now() });
      Object.assign(body.agentSession, {
        id: session.id,
        createdAt: now,
        creatorId: user.id,
        appUserId: APP_USER,
        issueId: issue.id,
        creator: { ...body.agentSession.creator, id: user.id, name: user.name, email: user.email },
        issue: { ...body.agentSession.issue, id: issue.id, title: issue.title, teamId: issue.teamId, team: teamOf(issue.teamId), identifier: issue.identifier, url: urlOf(issue), description: issue.description },
      });
      Object.assign(body.agentActivity, { agentSessionId: session.id, userId: user.id, user: { ...body.agentActivity.user, id: user.id, email: user.email } });
      const bytes = Buffer.from(JSON.stringify(body));
      const signature = createHmac("sha256", webhookSecret).update(bytes).digest("hex");
      deliveries.set(delivery, { bytes, signature });
      const sent = await post(delivery, bytes, signature);
      return { issue: issue.id, identifier: issue.identifier, session: session.id, delivery, sent };
    },

    /** `by` moves a card to the state of that name, and the app is notified as Linear does. */
    async move({ issueId, state, by = owner }) {
      const issue = card(issueId);
      issue.state = Object.values(WORKFLOW).find((each) => each.name === state);
      const user = users[by];
      const body = { type: "AppUserNotification", action: "issueStatusChanged", appUserId: APP_USER, webhookTimestamp: Date.now(), createdAt: new Date().toISOString(), notification: { issueId: issue.id, actorId: user.id, actor: { id: user.id, email: user.email }, createdAt: new Date().toISOString(), issue: { id: issue.id, identifier: issue.identifier, teamId: issue.teamId, team: teamOf(issue.teamId) } } };
      const bytes = Buffer.from(JSON.stringify(body));
      return post(randomUUID(), bytes, createHmac("sha256", webhookSecret).update(bytes).digest("hex"));
    },

    /** The same bytes under the same delivery id again, as Linear retries. */
    replay: (delivery) => post(delivery, deliveries.get(delivery).bytes, deliveries.get(delivery).signature),

    createIssue: (input) => createIssue(input),

    state: () => ({
      issues: [...issues.values()].map((issue) => ({ ...issue, url: urlOf(issue) })),
      sessions,
      activities: [...activities.values()],
      comments: [...comments.values()],
      attachments,
      relations,
      requests,
    }),

    /** The requests of `api.linear.app`: `[status, body]`. */
    handle({ path, headers, body }) {
      if (path === "/oauth/token") {
        const form = new URLSearchParams(body.toString());
        if (!form.get("client_id") || !form.get("client_secret")) return [401, { error: "invalid_client" }];
        const access = `lin_oauth_${randomUUID()}`;
        tokens.add(access);
        return [200, { access_token: access, refresh_token: randomUUID(), expires_in: 86399, scope: "read write" }];
      }
      if (path !== "/graphql") return [404, { errors: [{ message: "not found" }] }];
      const token = /^Bearer (.+)$/.exec(headers.authorization ?? "")?.[1];
      if (!tokens.has(token)) return [401, { errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] }];
      const { query, variables = {} } = JSON.parse(body.toString());
      requests.push(query.slice(0, 80));
      const data = answer(query, variables);
      return [200, data.errors ? data : { data }];
    },
  };
}
