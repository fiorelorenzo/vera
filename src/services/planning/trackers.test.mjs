// The same plan filed on GitHub and on Jira: what each holds is made, what it cannot is said before and written on the cards,
// and filing it again from nothing, as after a crash that lost the record, makes nothing twice. GitHub is answered through the
// Settings service's own tools over a repository in memory; Jira through the connector's tools as their schemas describe them.
import assert from "node:assert/strict";
import test from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGitHubTracker } from "../settings/github-tracker.mjs";
import { createFiler, newFiling } from "./filing/index.mjs";
import { guarded } from "./filing/tracker.fixture.mjs";
import { TransportError } from "./transport.mjs";

const PROJECT = "1".repeat(24);
const TREE = {
  version: 1,
  title: "Returns",
  project: { title: "Returns", new: true },
  milestones: [{ id: "m1", title: "The customer returns" }],
  cards: [
    { id: "c1", milestone: "m1", title: "Start a return", body: "From the order.", kind: "feature", estimate: 3, after: [] },
    { id: "c2", milestone: "m1", title: "Refund it", body: "When it arrives.", kind: "bug", after: ["c1"] },
    { id: "c3", milestone: null, title: "Show returns", body: "At the till.", kind: "feature", after: [], overlaps: { id: "#1", title: "List returns", url: "https://github.com/acme/shop/issues/1", choice: "link", tracker: "github", server: "github", container: "acme/shop", cardId: "1" } },
  ],
  leftOut: [],
};

const planOf = (tree) => ({ id: "plan-0123456789abcdef", by: "a".repeat(24), email: "ada@example.com", project: PROJECT, title: "Returns", goal: "", questions: [], findings: [], proposal: { ...structuredClone(tree), created: {} } });

async function file(transport, tree = TREE) {
  const plan = planOf(tree);
  const filer = createFiler({ transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test" });
  const target = await filer.inspect(plan, plan.proposal);
  plan.proposal.filing = newFiling(target, Date.now());
  await filer.run(plan, { state: () => plan.proposal.filing, save: async (apply) => apply(plan.proposal.filing, plan.proposal), alive: async () => {} });
  return { plan, target };
}

/** No pages: these plans go to a tracker, whose record page is then skipped. */
const noPages = {
  read: async () => {
    throw new TransportError("no pages", { state: "no_pages" });
  },
  write: async () => {
    throw new TransportError("no pages", { state: "no_pages" });
  },
};

function fakeGitHub({ issuesWrite = "write", push = true } = {}) {
  const state = { issues: [], milestones: [], blocked: new Map(), labels: [{ id: 1, name: "bug" }, { id: 2, name: "enhancement" }] };
  const stamp = () => new Date().toISOString();
  const issue = (fields) => {
    const number = state.issues.length + 1;
    const made = { number, id: 1000 + number, node_id: `I_${number}`, html_url: `https://github.com/acme/shop/issues/${number}`, state: "open", labels: [], comments: 0, said: [], created_at: stamp(), updated_at: stamp(), user: { login: "ada" }, ...fields };
    state.issues.push(made);
    return made;
  };
  issue({ title: "List returns", body: "Theirs." });
  const found = (number) => state.issues.find((each) => each.number === Number(number));
  const repo = { id: 7, full_name: "acme/shop", html_url: "https://github.com/acme/shop", has_issues: true, permissions: { push }, owner: { login: "acme" } };
  const github = {
    async get(_token, path) {
      const [route, query = ""] = path.split("?");
      const page = Number(new URLSearchParams(query).get("page") ?? 1);
      if (route === "/repositories/7") return repo;
      if (route === "/user/installations") return { installations: [{ account: { login: "acme" }, permissions: { issues: issuesWrite } }] };
      if (route === "/rate_limit") return { resources: { core: { remaining: 4000, reset: 0 } } };
      if (route === "/repos/acme/shop/labels") return page === 1 ? state.labels : [];
      if (route === "/repos/acme/shop/milestones") return page === 1 ? state.milestones : [];
      if (route === "/repos/acme/shop/issues") return page === 1 ? structuredClone([...state.issues].reverse()) : [];
      const [, number, sub] = /^\/repos\/acme\/shop\/issues\/(\d+)(?:\/(.*))?$/.exec(route) ?? [];
      if (sub === "comments") return found(number).said;
      if (sub === "dependencies/blocked_by") return (state.blocked.get(Number(number)) ?? []).map((id) => ({ id }));
      if (number) return structuredClone(found(number));
      throw Object.assign(new Error("not found"), { status: 404 });
    },
    async send(_token, method, path, body) {
      if (method === "POST" && path === "/repos/acme/shop/issues") return structuredClone(issue({ ...body, labels: (body.labels ?? []).map((name) => ({ name })), milestone: body.milestone ? { number: body.milestone } : null }));
      if (method === "POST" && path === "/repos/acme/shop/milestones") {
        const made = { number: state.milestones.length + 1, state: "open", ...body };
        state.milestones.push(made);
        return made;
      }
      const [, number, sub] = /^\/repos\/acme\/shop\/issues\/(\d+)(?:\/(.*))?$/.exec(path) ?? [];
      const each = found(number);
      if (sub === "comments") {
        each.said.push({ id: each.said.length + 1, body: body.body });
        each.comments += 1;
        return { id: each.said.length };
      }
      if (sub === "dependencies/blocked_by") {
        state.blocked.set(each.number, [...(state.blocked.get(each.number) ?? []), body.issue_id]);
        return {};
      }
      Object.assign(each, body.state ? { state: body.state } : {});
      return structuredClone(each);
    },
    graphql: async () => ({}),
  };
  const call = createGitHubTracker({
    accounts: { github, tokenFor: async () => ({ token: "user" }), refused: async () => {} },
    person: async (userId) => ({ userId }),
    records: { list: async () => [{ id: PROJECT, repositories: [{ repositoryId: 7, state: "ok" }] }] },
  });
  const transport = {
    links: async () => [{ server: "github", kind: "github", id: "r7", name: "acme/shop", url: "https://github.com/acme/shop/issues", state: "ok" }],
    call: async ({ identity, project, link, tool, args }) => {
      try {
        return await call({ userId: identity.userId }, { id: link.id, project, tool, args });
      } catch (error) {
        throw error.status === 404 ? new TransportError("no", { state: "no_access" }) : Object.assign(error, { tool: true });
      }
    },
    page: noPages,
  };
  return { state, transport };
}

test("a plan is filed on GitHub with milestones and dependencies, says what GitHub cannot hold, and once only", async () => {
  const { state, transport } = fakeGitHub();
  const { plan, target } = await file(transport);
  assert.deepEqual(target.cannot, ["no_new_project", "estimates"]);
  const made = Object.fromEntries(state.issues.slice(1).map((each) => [each.title, each]));
  assert.deepEqual(Object.keys(made), ["Show returns", "Start a return", "Refund it"], "those of no milestone first");
  assert.equal(state.milestones.length, 1);
  assert.equal(made["Start a return"].milestone.number, 1);
  assert.match(made["Start a return"].body, /Estimate: 3 points/);
  assert.match(made["Start a return"].body, /<!-- vera:plan plan-0123456789abcdef\/c1 -->/);
  assert.deepEqual(state.blocked.get(made["Refund it"].number), [made["Start a return"].id]);
  assert.match(made["Show returns"].body, /Related to https:\/\/github\.com\/acme\/shop\/issues\/1/);
  assert.deepEqual(made["Refund it"].labels, [{ name: "bug" }]);
  assert.deepEqual(plan.proposal.filing.diff, []);

  await file(transport);
  assert.equal(state.issues.length, 4, "found again by its marker");
  assert.equal(state.milestones.length, 1);
});

test("an App that may only read issues is said before the yes", async () => {
  const { transport } = fakeGitHub({ issuesWrite: "read" });
  const plan = planOf(TREE);
  const filer = createFiler({ transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test" });
  assert.equal((await filer.inspect(plan, plan.proposal)).blocked.code, "app_read_only");
});

function fakeJira({ links = true, points = true } = {}) {
  const state = { issues: [], links: [], calls: [], transitions: [] };
  const issue = (fields) => {
    const made = { key: `SHOP-${state.issues.length + 1}`, fields: { created: new Date().toISOString(), updated: new Date().toISOString(), status: { name: "To Do", statusCategory: { key: "new" } }, comment: [], labels: [], ...(state.assignee ? { assignee: state.assignee } : {}), ...fields } };
    state.issues.push(made);
    return made;
  };
  const operations = {
    listJiraProjectIssueTypesMetadata: () => ({ issueTypes: ["Epic", "Story", "Task", "Bug"].map((name, index) => ({ id: String(index + 1), name })) }),
    getJiraIssueTypeMetaWithFields: () => ({ fields: [{ fieldId: "summary", name: "Summary" }, ...(points ? [{ fieldId: "customfield_1", name: "Story Points" }] : [])] }),
    createJiraIssueLink: ({ linkType, inwardIssue, outwardIssue }) => (state.links.push([linkType, inwardIssue, outwardIssue]), {}),
    listJiraIssueTransitions: () => ({ transitions: state.transitions }),
  };
  const tools = {
    executeRead: ({ name, inputs }) => operations[name](inputs),
    executeWrite: ({ name, inputs }) => operations[name](inputs),
    transitionJiraIssue: ({ issueIdOrKey, transitionId }) => {
      state.issues.find((each) => each.key === issueIdOrKey).fields.status = state.transitions.find((each) => each.id === transitionId).to;
      return {};
    },
    searchJiraIssuesUsingJql: ({ jql }) => {
      const label = /labels = "([^"]+)"/.exec(jql)?.[1];
      const parent = /parent = "([^"]+)"/.exec(jql)?.[1];
      const found = state.issues.filter((each) => (label ? each.fields.labels.includes(label) : each.fields.parent?.key === parent));
      return {
        issues: found.map((each) => ({
          ...structuredClone(each),
          fields: { ...structuredClone(each.fields), issuelinks: state.links.filter(([type, , out]) => type === "Blocks" && out === each.key).map(([, inward]) => ({ type: { name: "Blocks" }, inwardIssue: { key: inward } })) },
        })),
        isLast: true,
      };
    },
    createJiraIssue: ({ issueType, summary, description, labels, parent, additional_fields: extra = {} }) => {
      const made = issue({ issuetype: { name: issueType }, summary, description, labels, parent: parent ? { key: parent } : undefined, customFields: extra });
      return { key: made.key };
    },
    getJiraIssue: ({ issueIdOrKey }) => structuredClone(state.issues.find((each) => each.key === issueIdOrKey) ?? {}),
  };
  const bounds = guarded();
  const transport = {
    links: async () => [{ server: "atlassian", kind: "jira", id: "SHOP", name: "Shop", site: "cloud-1", url: "https://acme.atlassian.net/browse/SHOP", state: "ok", tools: links ? Object.keys(tools) : Object.keys(tools).filter((name) => name !== "executeWrite") }],
    call: async (input) => {
      await bounds(input, (name, more) => tools[name](more));
      state.calls.push(input.tool);
      return tools[input.tool](input.args);
    },
    page: noPages,
  };
  return { state, transport };
}

const JIRA_TREE = { ...TREE, cards: TREE.cards.slice(0, 2) };

test("a plan is filed on Jira with each milestone as an epic, points and Blocks links, and once only", async () => {
  const { state, transport } = fakeJira();
  const { plan, target } = await file(transport, JIRA_TREE);
  assert.deepEqual(target.cannot, ["milestones_epics", "no_new_project"]);
  const [epic, first, second] = state.issues;
  assert.deepEqual([epic.fields.issuetype.name, epic.fields.summary], ["Epic", "The customer returns"]);
  assert.deepEqual([first.fields.issuetype.name, second.fields.issuetype.name], ["Story", "Bug"]);
  assert.equal(first.fields.parent.key, epic.key);
  assert.equal(first.fields.customFields["Story Points"], 3);
  assert.deepEqual(state.links, [["Blocks", first.key, second.key]]);
  assert.deepEqual(plan.proposal.filing.diff, []);
  await file(transport, JIRA_TREE);
  assert.equal(state.issues.length, 3, "found again by its label and marker");
});

test("a Jira card goes to the backlog, and taking back never marks one done where nothing cancels it", async () => {
  const { state, transport } = fakeJira();
  state.transitions = [
    { id: "11", name: "Backlog", to: { name: "Backlog", statusCategory: { key: "new" } } },
    { id: "31", name: "Done", to: { name: "Done", statusCategory: { key: "done" } } },
  ];
  const { plan } = await file(transport, JIRA_TREE);
  const [, first, second] = state.issues;
  assert.deepEqual([first.fields.status.name, second.fields.status.name], ["Backlog", "Backlog"]);
  plan.proposal.filing.undo = { closed: [] };
  const filer = createFiler({ transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test" });
  await filer.undo(plan, { state: () => plan.proposal.filing, save: async (apply) => apply(plan.proposal.filing, plan.proposal), alive: async () => {} });
  assert.deepEqual([first.fields.status.name, second.fields.status.name], ["Backlog", "Backlog"]);
  assert.deepEqual(plan.proposal.filing.undo.kept.map((each) => each.why), ["no_cancel", "no_cancel", "milestone"]);
});

test("Jira's epics go to the backlog, one found again included, and its default assignee is nobody's touch", async () => {
  const { state, transport } = fakeJira();
  state.assignee = { accountId: "lead" };
  await file(transport, JIRA_TREE);
  state.transitions = [
    { id: "11", name: "Backlog", to: { name: "Backlog", statusCategory: { key: "new" } } },
    { id: "41", name: "Cancel", to: { name: "Cancelled", statusCategory: { key: "done" } } },
  ];
  const { plan } = await file(transport, JIRA_TREE);
  assert.deepEqual(state.issues.map((each) => each.fields.status.name), ["Backlog", "Backlog", "Backlog"], "found again in To Do, and moved");

  const fresh = fakeJira();
  fresh.state.assignee = { accountId: "lead" };
  fresh.state.transitions = state.transitions;
  const made = await file(fresh.transport, JIRA_TREE);
  made.plan.proposal.filing.undo = { closed: [] };
  const filer = createFiler({ transport: fresh.transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test" });
  await filer.undo(made.plan, { state: () => made.plan.proposal.filing, save: async (apply) => apply(made.plan.proposal.filing, made.plan.proposal), alive: async () => {} });
  assert.deepEqual(made.plan.proposal.filing.undo.kept, []);
  assert.equal(plan.proposal.filing.diff.length, 0);
});

test("a Jira connector that cannot read transitions says on the tree that cards stay where they start", async () => {
  const { transport } = fakeJira();
  const links = await transport.links();
  transport.links = async () => [{ ...links[0], tools: links[0].tools.filter((name) => name !== "executeRead") }];
  const plan = planOf(JIRA_TREE);
  const filer = createFiler({ transport, words: (language) => chatStrings(language).planning.filing, domain: "vera.example.test" });
  assert.ok((await filer.inspect(plan, plan.proposal)).cannot.includes("backlog"));
});

test("where Jira refuses links or has no points field, the card says them", async () => {
  const { state, transport } = fakeJira({ links: false, points: false });
  const comments = [];
  const call = transport.call;
  transport.call = async (input) => (input.tool === "addOrEditJiraIssueComment" ? (comments.push(input.args), {}) : call(input));
  const { target } = await file(transport, JIRA_TREE);
  assert.deepEqual(target.cannot, ["milestones_epics", "no_new_project", "estimates", "dependencies"]);
  assert.match(state.issues[1].fields.description, /Estimate: 3 points/);
  assert.deepEqual(comments.map((each) => [each.issueIdOrKey, each.commentBody.split("\n")[0]]), [["SHOP-3", "Blocked by SHOP-2"]]);
});
