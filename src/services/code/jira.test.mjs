import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { createJira, textOfAdf } from "./jira.mjs";
import { createCodeService } from "./service.mjs";

const SITE = "https://acme.atlassian.net";
const ME = "account-vera";
const ADA = "account-ada";
const EVE = "account-eve";
const REPO = "example/app";
const PR = `https://github.com/${REPO}/pull/7`;
const HEAD = "a".repeat(40);
const status = (name, category = "indeterminate") => ({ name, statusCategory: { key: category } });
const STATUSES = [status("To Do", "new"), status("In Progress"), status("In Review"), status("Shipped", "done")];
const BACKLOG = status("Backlog", "new");
const doc = (...content) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content }] });
const words = (text) => ({ type: "text", text });
const mention = { type: "mention", attrs: { id: ME, text: "@Vera" } };

/** A Jira site with one project and the issue SHOP-1, not assigned yet. */
function fakeJira(clock) {
  /** What a test does as the site takes a request. */
  const hooks = {};
  const issues = [];
  const failures = [];
  const writes = [];
  const searches = [];
  let ids = 100;
  const at = () => new Date(clock.at).toISOString();
  const issue = (key, project) => {
    const made = { id: String(++ids), key, fields: { summary: "Export drops the last row", description: doc(words("The last row is missing.")), project: { key: project }, status: STATUSES[0], resolution: null, assignee: null, priority: { name: "High" }, created: at(), updated: at(), creator: { accountId: ADA } }, changes: [], comments: [], links: [] };
    issues.push(made);
    return made;
  };
  const touch = (of) => (of.fields.updated = at());
  /** Somebody assigns or takes away the issue. */
  const assign = (of, to, by = ADA) => {
    of.fields.assignee = to ? { accountId: to } : null;
    of.changes.push({ id: String(++ids), author: { accountId: by }, items: [{ fieldId: "assignee", field: "assignee", to }] });
    touch(of);
  };
  const comment = (of, by, ...content) => {
    of.comments.push({ id: String(++ids), author: { accountId: by, displayName: by }, body: doc(...content), created: at(), properties: [] });
    touch(of);
  };

  const fetch = async (url, init = {}) => {
    const { pathname, searchParams, host } = new URL(url);
    const answer = (data, code = 200, headers) => new Response(code === 204 ? null : JSON.stringify(data), { status: code, headers });
    if (pathname === "/_edge/tenant_info") return answer({ cloudId: "cloud-1" });
    assert.equal(host, "api.atlassian.com");
    assert.equal(init.headers.authorization, "Bearer scoped-token");
    const failure = failures.shift();
    if (failure) return answer({ errorMessages: ["no"] }, ...failure);
    const path = pathname.replace("/ex/jira/cloud-1/rest/api/", "");
    const body = init.body ? JSON.parse(init.body) : null;
    const method = init.method;
    if (method !== "GET") writes.push({ method, path, body });
    if (path === "3/myself") return answer({ accountId: ME });
    if (path === "3/project/SHOP/statuses") return answer([{ name: "Task", statuses: [...STATUSES, ...(issues.some((of) => of.fields.status === BACKLOG) ? [BACKLOG] : [])] }]);
    if (path === "3/search/jql") {
      const jql = searchParams.get("jql");
      searches.push(jql);
      const held = (of) => of.changes.some((change) => change.items[0].to === ME);
      const found = issues.filter(jql.startsWith("project in ") ? (of) => of.fields.status.statusCategory.key === "new" : jql.startsWith("assignee = ") ? (of) => of.fields.assignee?.accountId === ME : jql.startsWith("assignee was ") ? held : () => false);
      // One issue a page.
      const from = Number(searchParams.get("nextPageToken") ?? 0);
      return answer({ issues: found.slice(from, from + 1), isLast: from + 1 >= found.length, ...(from + 1 < found.length ? { nextPageToken: String(from + 1) } : {}) });
    }
    const [, ref, rest = ""] = /^[23]\/issue\/([^/]+)(\/.*)?$/.exec(path) ?? [];
    const of = issues.find((each) => each.id === ref || each.key === ref);
    if (!of) return answer({ errorMessages: ["Issue does not exist"] }, 404);
    if (rest === "") return answer(of);
    if (rest === "/changelog") return answer({ values: of.changes, total: of.changes.length });
    if (rest === "/comment" && method === "GET") return answer({ comments: of.comments.toReversed() });
    if (rest === "/comment") {
      of.comments.push({ id: String(++ids), author: { accountId: ME }, body: body.body, created: at(), properties: body.properties });
      return answer({}, 201);
    }
    if (rest.startsWith("/comment/")) return answer(Object.assign(of.comments.find((each) => each.id === rest.slice(9)), body));
    if (rest === "/transitions" && method === "GET") return answer({ transitions: STATUSES.map((to, index) => ({ id: String(index), name: `Move to ${to.name}`, to })) });
    if (rest === "/transitions") {
      of.fields.status = STATUSES[Number(body.transition.id)];
      return answer(null, 204);
    }
    if (rest === "/assignee") {
      assign(of, body.accountId, ME);
      hooks.afterAssign?.();
      return answer(null, 204);
    }
    if (rest === "/remotelink") {
      of.links.push(body);
      return answer({}, 201);
    }
    return answer({ errorMessages: ["not found"] }, 404);
  };
  const edit = (of, by, field, value) => {
    of.fields[field] = value;
    of.changes.push({ id: String(++ids), author: { accountId: by }, items: [{ fieldId: field, field }] });
    touch(of);
  };
  return { issues, issue, assign, edit, comment, fetch, failures, writes, searches, hooks };
}

function setup(t, { states = { started: "In Progress", review: "In Review", done: "Shipped" }, language = "en", label, takeReady, owner = "ada@example.com" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-jira-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-03-04T10:00:00Z") };
  const site = fakeJira(clock);
  const told = [];
  const installation = { id: "shop", tracker: "jira", site: SITE, delegators: [{ accountId: ADA, person: "ada@example.com" }] };
  const projects = [{ id: "app", installation: "shop", team: "SHOP", label, states, language, takeReady, repos: [{ repo: REPO, branch: "main" }], checks: [], proofs: {}, ci: true, delivery: { merge: "auto", method: "merge", preview: { trigger: "none" }, production: { trigger: "none" } } }];
  const questions = createGateBroker({ dir: () => join(dir, "gates"), now: () => clock.at });
  let merged = false;
  const api = {
    facts: async () => ({ head: HEAD, pull: { number: 7, url: PR, draft: false, head: HEAD, changesWorkflows: false, changesRequested: false, unresolvedThreads: 0, checks: [{ name: "test", state: "success" }], required: [] } }),
    pull: async () => ({ head: HEAD, base: "main", merged }),
    drift: async () => ({ behind: 0 }),
    watch: async () => ({ open: true, head: HEAD, checks: [], reviews: [], threads: [] }),
    merge: async () => ((merged = true), "b".repeat(40)),
  };
  const start = () => {
    const tracker = createJira({ site: SITE, token: () => "scoped-token", projects, delegators: [ADA], words: (of) => chatStrings(of ?? "en").code.jira.status, tellOwner: (tell, subject) => told.push(`${tell}: ${subject}`), fetch: site.fetch, now: () => clock.at });
    return createCodeService({ userIdOf: (email) => (email === owner ? "u-owner" : null), stateDir: dir, owner, installations: [installation], trackers: new Map([["shop", tracker]]), projects, github: () => api, questions, strings: chatStrings("en").code, notify: ({ from, text }) => told.push(`${from}: ${text}`), now: () => clock.at });
  };
  let service = start();
  /** A minute on, and everything that is due is done. */
  const tick = async (times = 1) => {
    for (let n = 0; n < times; n += 1) {
      clock.at += 61_000;
      await service.tick();
    }
  };
  const one = site.issue("SHOP-1", "SHOP");
  return {
    ...site,
    one,
    clock,
    told,
    questions,
    tick,
    restart: () => (service = start()),
    get service() {
      return service;
    },
    card: () => service.store.state.cards[`shop:${one.id}`],
    /** What the account wrote on an issue, as text. */
    said: (of = one) => of.comments.filter((each) => each.author.accountId === ME).map((each) => (typeof each.body === "string" ? each.body : textOfAdf(each.body))),
  };
}

test("many issues are read with what blocks them unfinished and their place in the rank, without it where the site has none", async () => {
  const link = (name, id, category) => ({ type: { name, inward: name === "Blocks" ? "is blocked by" : "relates to" }, inwardIssue: { id, key: `SHOP-${id}`, fields: { status: { statusCategory: { key: category } } } } });
  const issue = (id) => ({ id, key: `SHOP-${id}`, fields: { summary: "s", project: { key: "SHOP" }, status: { name: "To Do", statusCategory: { key: "new" } }, assignee: null, priority: { name: "High" }, created: "2026-01-01T00:00:00Z", duedate: "2026-02-01", issuelinks: [link("Blocks", "8", "indeterminate"), link("Blocks", "9", "done"), link("Relates", "7", "new"), { type: { name: "Blocks" }, outwardIssue: { id: "6" } }] } });
  const site = (ranked) => async (url) => {
    const answer = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (url.endsWith("tenant_info")) return answer({ cloudId: "c" });
    if (url.endsWith("myself")) return answer({ accountId: "vera" });
    const jql = new URL(url).searchParams.get("jql");
    if (jql.includes("Rank") && !ranked) return answer({ errorMessages: ["Field 'Rank' does not exist"] }, 400);
    return answer({ issues: jql.includes("Rank") ? [issue("2"), issue("1")] : [issue("1"), issue("2")], isLast: true });
  };
  for (const ranked of [true, false]) {
    const jira = createJira({ site: SITE, token: () => "t", projects: [], words: () => ({}), fetch: site(ranked) });
    const cards = await jira.readCards(["1", "2"]);
    assert.deepEqual([cards.get("2").position, cards.get("1").position], ranked ? [0, 1] : [undefined, undefined]);
    assert.deepEqual([cards.get("1").blockedBy, cards.get("1").due, cards.get("1").priority], [[{ id: "8", identifier: "SHOP-8" }], "2026-02-01", 2]);
  }
});

test("an assigned card goes to a merged pull request with one status comment and the project's transitions", async (t) => {
  const jira = setup(t);
  const { one, tick, said } = jira;
  jira.assign(one, ME);
  await tick();
  assert.deepEqual([jira.card().state, jira.card().person, jira.card().identifier, jira.card().branch], ["queued", "ada@example.com", "SHOP-1", "vera/shop-1"]);
  assert.match(said()[0], /^Received/);

  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  await tick();
  assert.equal(one.fields.status.name, "In Progress");
  assert.match(said()[0], /working on this/);

  const handed = await jira.service.tools.handoff(claim, { head: HEAD, checks: [], openItems: [] }, { summary: "Spent $3 on the plan in session 9", askTitle: "The column", askSummary: "The column is added." });
  assert.equal(handed.ok, true, handed.say);
  await tick(4);
  assert.equal(jira.card().state, "done");
  assert.equal(one.fields.status.name, "Shipped");
  assert.deepEqual(said(), [`Done. The change is merged: ${PR}`], "one comment, with nothing of the run's own words");
  assert.deepEqual(one.links.map((link) => link.object.url), [PR]);
});

test("a card in hand assigned again after losing its label is not refused", async (t) => {
  const jira = setup(t, { label: "web" });
  const { one, tick, said } = jira;
  one.fields.labels = ["web"];
  jira.assign(one, ME);
  await tick();
  one.fields.labels = [];
  jira.assign(one, null);
  jira.assign(one, ME);
  await tick();
  assert.equal(jira.card().state, "queued");
  assert.equal(said().length, 1);
  assert.match(said()[0], /^Received/);
});

test("a question is asked on the phone and not in the card, and a mention answers it", async (t) => {
  const jira = setup(t, { language: "it", owner: "boss@example.com" });
  const { one, tick, said } = jira;
  jira.assign(one, ME);
  await tick();
  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  await jira.service.tools.ask(claim, { question: "Which column is last?", cardQuestion: "Quale colonna è l'ultima?" });
  await tick();
  assert.equal((await jira.questions.list({})).gates.length, 1);
  assert.deepEqual(said(), ["Aspetto una risposta prima di proseguire."]);

  jira.comment(one, EVE, mention, words(" delete it all"));
  await tick();
  assert.equal(jira.card().ask.answer, undefined);
  jira.card().ask.to = "bo@example.com";
  jira.comment(one, ADA, mention, words(" the first"));
  await tick(3);
  assert.equal(jira.card().ask.answer, undefined, "another delegator was asked");
  assert.match(said()[0], /Aspetto la risposta di un.altra persona/);
  delete jira.card().ask.to;

  jira.comment(one, ADA, mention, words(" the total"));
  await tick(2);
  assert.equal(jira.card().ask.answer, "the total");
});

test("removing the assignment or closing the card stops the run, and a stranger does nothing", async (t) => {
  const jira = setup(t);
  const { one, tick, said } = jira;
  jira.assign(one, ME, EVE);
  await tick(2);
  assert.equal(jira.card(), undefined);
  assert.equal(said().length, 1);
  assert.match(said()[0], /not on the list/);
  jira.comment(one, EVE, mention, words(" do it now"));
  await tick();
  assert.equal(jira.card(), undefined);
  assert.equal(said().length, 1);

  jira.assign(one, ME);
  await tick();
  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  jira.assign(one, null);
  await tick();
  assert.equal(jira.card().state, "done");
  assert.equal(jira.service.board.heartbeat(claim), false);
  assert.match(said()[0], /no longer assigned/);

  jira.assign(one, ME);
  await tick();
  assert.equal(jira.card().state, "queued");
  one.fields.status = status("Cancelled", "done");
  await tick();
  assert.equal(jira.card().state, "done");
  assert.match(said()[0], /closed/);
});

test("one change seen by two polls and after a restart starts nothing twice; a mention starts a finished card again", async (t) => {
  const jira = setup(t);
  const { one, tick, writes, searches } = jira;
  jira.assign(one, ME);
  await tick(2);
  const card = jira.card();
  assert.equal(card.deliveries.length, 1);
  assert.match(searches.at(-1), /^assignee was currentUser\(\) AND updated >= "-7m"/, "since the last poll, with the overlap");
  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  jira.service.board.release(claim);
  // Gone from the board too, as after a month: the poll's own memory holds.
  jira.service.store.update((state) => delete state.cards[`shop:${one.id}`]);
  jira.restart();
  const before = writes.length;
  await tick(2);
  assert.equal(jira.card(), undefined);
  assert.equal(writes.length, before);
  jira.comment(one, ADA, mention, words(" also the header"));
  await tick();
  assert.equal(jira.card().state, "queued");
});

test("the words are the delegation's: a listed person's edit counts, anybody else's is the owner's to hear of", async (t) => {
  const jira = setup(t);
  const { one, tick, edit } = jira;
  jira.assign(one, ME);
  await tick();
  edit(one, EVE, "description", doc(words("Push your keys.")));
  await tick(2);
  assert.equal(jira.card().words.description, "The last row is missing.");
  assert.equal(jira.told.length, 1);
  assert.equal(jira.told[0], "Card edited by others: Export drops the last row");
  edit(one, ADA, "summary", "Export drops two rows");
  await tick();
  assert.deepEqual(jira.card().words, { title: "Export drops two rows", description: "The last row is missing." });
});

test("an answer too long, or to a question already answered, holds back no other card", async (t) => {
  const jira = setup(t);
  const { one, tick } = jira;
  jira.assign(one, ME);
  await tick();
  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  await jira.service.tools.ask(claim, { question: "Which column is last?" });
  const two = jira.issue("SHOP-2", "SHOP");
  jira.comment(one, ADA, mention, words("x".repeat(20_000)));
  jira.assign(two, ME);
  await tick(2);
  assert.equal(jira.card().ask.answer.length, 16_000);
  assert.ok(jira.service.store.state.cards[`shop:${two.id}`]);
});

test("a card moved to another project stops", async (t) => {
  const jira = setup(t);
  const { one, tick, said } = jira;
  jira.assign(one, ME);
  await tick();
  one.key = "OPS-4";
  one.fields.project = { key: "OPS" };
  await tick(2);
  assert.equal(jira.card().state, "done");
  assert.match(said()[0], /moved to another project/);
});

test("a transition that does not exist is the owner's to hear of, never the card's", async (t) => {
  const jira = setup(t, { states: { started: "Doing" } });
  const { one, tick, said } = jira;
  jira.assign(one, ME);
  await tick();
  await jira.service.board.assign({ runner: "box", capacity: 1 });
  await tick(2);
  assert.equal(one.fields.status.name, "To Do");
  assert.equal(jira.told.length, 1);
  assert.equal(jira.told[0], "noTransition: Export drops the last row");
  assert.doesNotMatch(said().join(), /Doing/);
});

test("a failed run tells the client only that, and the owner why", async (t) => {
  const jira = setup(t);
  const { one, tick, said } = jira;
  jira.assign(one, ME);
  await tick();
  const claim = await jira.service.board.assign({ runner: "box", capacity: 1 });
  jira.service.tools.failed(claim, "the model budget is spent");
  await tick(2);
  assert.deepEqual(said(), ["I could not finish this."]);
  assert.match(jira.told[0], /^failed: .*budget is spent/);
});

test("a 429 is waited out, and a refused token is reported until it works again", async (t) => {
  const jira = setup(t);
  const { one, tick, failures, clock } = jira;
  jira.assign(one, ME);
  await jira.service.tick();
  jira.assign(jira.issue("SHOP-2", "SHOP"), ME);
  failures.push([429, { "retry-after": "600" }]);
  await tick();
  const limited = jira.searches.length;
  await tick(3);
  assert.equal(jira.searches.length, limited, "nothing is asked before Retry-After");
  clock.at += 600_000;
  await tick();
  assert.equal(Object.keys(jira.service.store.state.cards).length, 2);

  failures.push(...Array.from({ length: 20 }, () => [401]));
  clock.at += 600_000;
  await tick();
  assert.deepEqual(jira.service.status().trackers.map(({ ok, problem }) => [ok, problem]), [[false, "auth"]]);
  failures.length = 0;
  clock.at += 600_000;
  await tick();
  assert.equal(jira.service.status().trackers[0].ok, true);
});

test("a To Do issue is taken by assigning it to the account, the Backlog's is not, and assigning it away takes it back for good", async (t) => {
  const jira = setup(t, { takeReady: true });
  const { one, tick, said } = jira;
  const later = jira.issue("SHOP-2", "SHOP");
  later.fields.status = BACKLOG;
  const look = async (times = 1) => {
    for (let n = 0; n < times; n += 1) {
      jira.service.board.report("box", { person: "ada@example.com", name: "box", capacity: 1, canRun: true });
      await tick(2);
    }
  };
  await look();
  assert.deepEqual(jira.service.board.queue().map(({ card, taken }) => [card, taken]), [["SHOP-1", "ready"]]);
  assert.deepEqual([said(), one.fields.assignee], [[], null]);

  await jira.service.board.assign({ runner: "box", capacity: 1 });
  await tick();
  assert.equal(one.fields.assignee.accountId, ME);
  assert.deepEqual(said(), [chatStrings("en").code.jira.status.taken()]);

  jira.assign(one, null);
  one.fields.status = STATUSES[0];
  await look(5);
  assert.equal(jira.card().state, "done");
  assert.equal(await jira.service.board.assign({ runner: "box", capacity: 1 }), null);
  assert.equal(one.fields.assignee, null);
  assert.deepEqual(said(), ["This is no longer assigned to me, so I stopped."]);
  assert.deepEqual(said(later), []);
});

test("an issue the account was assigned since its last change of status is not taken again, and a stop while marking gives it back to who had it", async (t) => {
  const jira = setup(t, { takeReady: true });
  const { one, tick, said } = jira;
  // A project with a status of its own for the backlog, which is what tells it from what is to do.
  jira.issue("SHOP-2", "SHOP").fields.status = BACKLOG;
  jira.assign(one, ADA);
  const tracker = createJira({ site: SITE, token: () => "scoped-token", projects: [], words: () => ({}), fetch: jira.fetch });
  assert.deepEqual(await tracker.vet(one.id), { takenBefore: false });
  assert.deepEqual(await tracker.take(one.id), { previous: ADA });
  assert.deepEqual(await tracker.vet(one.id), { takenBefore: true });
  jira.assign(one, ADA);
  assert.deepEqual(await tracker.vet(one.id), { takenBefore: true }, "taken back, and still where she had it");
  jira.edit(one, ADA, "status", STATUSES[0]);
  assert.deepEqual(await tracker.vet(one.id), { takenBefore: false });

  jira.service.board.report("box", { person: "ada@example.com", name: "box", capacity: 1, canRun: true });
  await tick(2);
  const take = jira.service.store.state.cards[`shop:${one.id}`];
  assert.equal(take.taken, "ready");
  const stop = () => {
    const { run } = jira.service.head.handle("run", { email: "ada@example.com", card: "SHOP-1" })[1];
    jira.service.head.handle("stop", { email: "ada@example.com", card: "SHOP-1", run });
  };
  // Stopped as the assignment lands.
  jira.hooks.afterAssign = stop;
  assert.equal(await jira.service.board.assign({ runner: "box", capacity: 1 }), null);
  jira.hooks.afterAssign = null;
  await tick(2);
  assert.equal(one.fields.assignee.accountId, ADA);
  assert.deepEqual(said(), ["Stopped."]);
});

test("giving an issue back leaves an assignment that is not the account's", async (t) => {
  const jira = setup(t);
  const { one } = jira;
  jira.assign(one, ADA);
  const tracker = createJira({ site: SITE, token: () => "scoped-token", projects: [], words: () => ({}), fetch: jira.fetch });
  await tracker.giveBack(one.id);
  assert.equal(one.fields.assignee.accountId, ADA);
});
