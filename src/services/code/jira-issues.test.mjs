import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { jiraIssues } from "./jira-issues.mjs";
import { createCodeService } from "./service.mjs";

/** A project of a site with one issue, answering what the adapter asks. */
function fakeJira() {
  const made = [];
  const links = [];
  const open = [{ key: "SHOP-1", fields: { summary: "Checkout drops the coupon" } }];
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const answer = (data, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status });
    if (pathname === "/rest/api/2/issue/SHOP-1") return answer({ fields: { project: { key: "SHOP" }, labels: ["web", "urgent"] } });
    if (pathname === "/rest/api/3/issue/createmeta/SHOP/issuetypes") return answer({ issueTypes: [{ id: "10", name: "Bug" }, { id: "11", name: "Task" }, { id: "12", name: "Sub-task", subtask: true }] });
    if (pathname.startsWith("/rest/api/3/issue/createmeta/SHOP/issuetypes/")) return answer({ fields: [{ key: "priority", allowedValues: [{ id: "2", name: "High" }] }] });
    if (pathname === "/rest/api/3/search/jql") {
      const jql = searchParams.get("jql");
      const label = /labels = "([^"]+)"/.exec(jql)?.[1];
      return answer({ issues: label ? made.filter((each) => each.fields.labels.includes(label)) : open.filter((each) => jql.includes(each.fields.summary)) });
    }
    if (pathname === "/rest/api/2/issue") {
      const issue = { key: `SHOP-${made.length + 2}`, fields: body.fields };
      made.push(issue);
      return answer({ key: issue.key }, 201);
    }
    if (pathname === "/rest/api/2/issueLink") return links.push(body) && answer({}, 201);
    return answer({ errorMessages: ["not found"] }, 404);
  };
  return { made, links, issues: jiraIssues({ api: "https://api.test", site: "https://acme.atlassian.net", authorization: () => "Bearer t", fetch }) };
}

async function running(t, findings = { bug: "auto" }, label) {
  const dir = mkdtempSync(join(tmpdir(), "code-jira-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const jira = fakeJira();
  const now = () => Date.parse("2026-03-04T10:00:00Z");
  const said = [];
  // What the rest of the adapter will answer, for a card already claimed.
  const tracker = { ...jira.issues, check: async () => {}, readCard: async () => ({ delegated: true, closed: false, priority: 2, createdAt: "2026-01-01T00:00:00Z" }), exists: async () => false, write: (entry) => (entry.kind === "relate" ? jira.issues.relate(entry) : said.push(entry.body)) };
  const service = createCodeService({ userIdOf: (email) => (email === "ada@example.com" ? "u-owner" : null), stateDir: dir, owner: "ada@example.com", installations: [{ id: "shop" }], trackers: new Map([["shop", tracker]]), projects: [{ id: "app", installation: "shop", repos: [{ repo: "example/app" }], delivery: {}, findings, label }], questions: createGateBroker({ dir: () => join(dir, "gates"), now }), strings: chatStrings("en").code, notify: () => {}, now });
  service.board.enqueue({ person: "ada@example.com", installation: "shop", project: "app", delivery: "d1", card: { id: "SHOP-1", identifier: "SHOP-1", priority: 2, createdAt: "2026-01-01T00:00:00Z" } });
  const claim = await service.board.assign({ runner: "box", capacity: 1 });
  const report = (finding) => service.findings.report(claim, { kind: "bug", severity: "high", basis: "ran", observed: "o", needed: "n", doneWhen: "d", ...finding });
  return { ...jira, service, report, said };
}

test("a finding becomes a linked issue of the type of its kind, once", async (t) => {
  const { service, report, made, links, issues } = await running(t);
  assert.equal((await report({ title: "The total is rounded twice" })).ok, true);
  await service.tick();
  const [{ fields }] = made;
  assert.deepEqual([fields.issuetype, fields.priority, fields.summary], [{ id: "10" }, { id: "2" }, "The total is rounded twice"]);
  assert.match(fields.description, /\*Observed\.\* o[\s\S]*\[SHOP-1\|https:\/\/acme\.atlassian\.net\/browse\/SHOP-1\]/);
  assert.deepEqual(links.map((link) => [link.inwardIssue.key, link.outwardIssue.key]), [["SHOP-1", "SHOP-2"]]);
  const again = await issues.createIssue({ id: fields.labels[0].slice("vera-".length), teamId: "SHOP", title: "x", description: "y" });
  assert.deepEqual([again.id, made.length], ["SHOP-2", 1]);
});

test("an issue filed beside one of a project told apart by a label carries that label, and no other of the source's", async (t) => {
  const { report, made, service } = await running(t, { bug: "auto" }, "web");
  await report({ title: "The total is rounded twice" });
  await service.tick();
  assert.deepEqual([made[0].fields.issuetype, made[0].fields.labels.slice(1)], [{ id: "10" }, ["web"]]);
});

test("on a client's site even a blocking bug is asked unless the project says auto", async (t) => {
  const { report, made } = await running(t, {});
  assert.match((await report({ severity: "blocking", title: "Anyone can read another basket" })).say, /owner is asked/);
  assert.equal(made.length, 0);
});

test("a proposal waits for the yes, and a site's refusal is said with the field", async (t) => {
  const { report, made } = await running(t);
  await report({ kind: "feature", title: "Save the basket between visits" });
  assert.equal(made.length, 0);
  const refusing = jiraIssues({ api: "https://api.test", site: "https://acme.atlassian.net", authorization: () => "Bearer t", fetch: async () => new Response(JSON.stringify({ errors: { customfield_1: "Team is required." } }), { status: 400 }) });
  await assert.rejects(refusing.createIssue({ id: "1", teamId: "SHOP", title: "t", description: "d", labelIds: ["10"] }), (error) => error.kind === "permanent" && /customfield_1: Team is required/.test(error.message));
});
