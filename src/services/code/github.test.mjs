import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHub } from "./github.mjs";
import { fakeRepository } from "./github.fixture.mjs";

const page = (threads, contexts, more = {}, oid = "abc") => ({
  data: {
    repository: {
      ref: { target: { oid: "abc" } },
      pullRequests: {
        nodes: [
          { number: 9, isCrossRepository: true },
          {
            number: 7, url: "u", isDraft: false, isCrossRepository: false, reviewDecision: "CHANGES_REQUESTED", headRefOid: "abc",
            reviewThreads: { nodes: threads, pageInfo: { hasNextPage: Boolean(more.threads), endCursor: more.threads ?? null } },
            commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts: { nodes: contexts, pageInfo: { hasNextPage: Boolean(more.checks), endCursor: more.checks ?? null } } } } }] },
          },
        ],
      },
    },
  },
});

/** GitHub with these GraphQL pages and these REST answers. */
function api({ pages, files = [], protection = [], rules = [], rulesStatus = 200 }) {
  const asked = [];
  const github = createGitHub({
    token: () => "t",
    fetch: async (url, init) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === "/graphql") {
        asked.push(JSON.parse(init.body).variables);
        return Response.json(pages.shift());
      }
      if (pathname.endsWith("/files")) return Response.json(files.slice((searchParams.get("page") - 1) * 100, searchParams.get("page") * 100));
      if (pathname.includes("/rules/")) return Response.json(rules, { status: rulesStatus });
      return Response.json({ protection: { required_status_checks: { contexts: protection } } });
    },
  });
  return { github, asked, facts: () => github.facts("acme/app", "vera/card-1", "main") };
}

test("the facts count every page of threads and checks, and never a pull request from a fork", async () => {
  const pages = [
    page([{ isResolved: false }], [{ name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "lint", status: "IN_PROGRESS", conclusion: null }], { threads: "t1" }),
    page([{ isResolved: false }, { isResolved: true }], [{ context: "deploy", state: "ERROR" }, { name: "scan", status: "COMPLETED", conclusion: "CANCELLED" }]),
  ];
  const { asked, facts } = api({ pages });
  const { head, pull } = await facts();
  assert.deepEqual([head, pull.number, pull.head, pull.unresolvedThreads, pull.changesRequested, pull.changesWorkflows], ["abc", 7, "abc", 2, true, false]);
  assert.deepEqual(pull.checks.map((check) => [check.name, check.state]), [["unit", "success"], ["lint", "pending"], ["deploy", "failure"], ["scan", "failure"]]);
  assert.equal(asked[1].threads, "t1");
});

test("a workflow or an action touched, renamed or removed is seen, on any page of the files", async () => {
  const others = Array.from({ length: 100 }, (_, i) => ({ filename: `src/${i}.js` }));
  const changes = async (files) => (await api({ pages: [page([], [])], files }).facts()).pull.changesWorkflows;
  assert.equal(await changes([...others, { filename: ".github/workflows/ci.yml" }]), true);
  assert.equal(await changes([{ filename: ".github/actions/setup/action.yml" }]), true);
  assert.equal(await changes([{ filename: "old-ci.yml", previous_filename: ".github/workflows/ci.yml" }]), true);
  assert.equal(await changes([...others, { filename: ".github/CODEOWNERS" }]), false);
});

test("the checks the base requires come from protection and rulesets, and only this head's checks count", async () => {
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "e2e" }] } }, { type: "deletion" }];
  const { pull } = await api({ pages: [page([], [], {}, "old")], protection: ["unit"], rules }).facts();
  assert.deepEqual(pull.required, ["unit", "e2e"]);
  assert.equal(pull.head, "old", "a rollup of another commit is not the head's");
  const without = api({ pages: [page([], [])], rules: { message: "Upgrade to GitHub Pro" }, rulesStatus: 403 });
  assert.deepEqual((await without.facts()).pull.required, []);
  await assert.rejects(api({ pages: [page([], [])], rules: { message: "rate limit exceeded" }, rulesStatus: 403 }).facts(), { status: 403 });
});

test("a base that moved is measured and merged in, and one that conflicts is said to, with the files both changed", async () => {
  const { github, push, open, files } = fakeRepository();
  const clean = push("vera/app-1", { "c.txt": "new" });
  const clash = push("vera/app-2", { "a.txt": "mine", "c.txt": "new" });
  const number = open("vera/app-2");
  push("main", { "a.txt": "theirs", "b.txt": "theirs" });
  const drift = await github.drift("acme/app", "main", clash);
  assert.equal(drift.behind, 1);
  const made = await github.mergeInto("acme/app", "vera/app-1", drift.tip, "Merge main");
  assert.deepEqual([made.parents, files(made.sha)["b.txt"]], [[clean, drift.tip], "theirs"]);
  assert.equal(await github.mergeInto("acme/app", "vera/app-1", drift.tip, "Merge main"), null, "nothing left to merge");
  assert.deepEqual(await github.mergeInto("acme/app", "vera/app-2", drift.tip, "Merge main"), { conflict: true });
  assert.deepEqual(await github.changedByBoth("acme/app", number, drift.fork, drift.tip), ["a.txt"]);
  assert.equal(await github.bringsWorkflows("acme/app", drift.fork, drift.tip), false);
  push("main", { ".github/workflows/ci.yml": "on: push" });
  const after = await github.drift("acme/app", "main", clash);
  assert.equal(await github.bringsWorkflows("acme/app", after.fork, after.tip), true);
});

test("the checks that report again after a push are all but those of a workflow run by another event", async () => {
  const runs = { workflow_runs: [{ check_suite_id: 1, event: "pull_request" }, { check_suite_id: 2, event: "issue_comment" }] };
  const checks = [{ name: "test", suite: 1 }, { name: "triage", suite: 2 }, { name: "coverage" }];
  const reading = (status) => createGitHub({ token: () => "t", fetch: async () => Response.json(status === 200 ? runs : { message: "no" }, { status }) }).rerunning("acme/app", "abc", checks);
  assert.deepEqual(await reading(200), ["test", "coverage"]);
  // A token that may not read the runs of Actions waits for every one.
  assert.deepEqual(await reading(403), ["test", "triage", "coverage"]);
});

test("an error of the API is thrown, never read as no pull request", async () => {
  const failing = (body, status = 200) => createGitHub({ token: () => "t", fetch: async () => Response.json(body, { status }) }).facts("acme/app", "b", "main");
  await assert.rejects(failing({ errors: [{ message: "rate limited" }] }), /rate limited/);
  await assert.rejects(failing({ message: "Bad credentials" }, 401), { status: 401 });
});
