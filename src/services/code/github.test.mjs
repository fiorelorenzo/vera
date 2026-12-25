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

test("an update is the approved commit with the base merged in and nothing else, whoever made it", async () => {
  const { github, repo, push, commit, sha, files } = fakeRepository();
  const approved = push("vera/app-1", { "a.txt": "mine" });
  push("main", { "b.txt": "theirs" });
  const { tip } = await github.drift("acme/app", "main", approved);
  const is = (head, from = approved) => github.isUpdate("acme/app", head, from, "main");

  const made = await github.mergeInto("acme/app", "vera/app-1", tip, "Merge main");
  assert.deepEqual([made.parents, files(made.sha)], [[approved, tip], { "a.txt": "mine", "b.txt": "theirs" }]);
  assert.equal(await is(made.sha), true);
  assert.equal(await is(commit([approved, tip], files(made.sha))), true, "the same merge made by somebody else");
  assert.equal(await is(commit([approved, tip], { ...files(made.sha), "c.txt": "slipped in" })), false, "a merge that carries more than the merge");
  assert.equal(await is(commit([approved, tip], files(approved))), false, "a merge that drops the base's change");
  assert.equal(await is(commit([approved], files(made.sha))), false, "no merge at all");
  assert.equal(await is(commit([approved, commit([tip], { "a.txt": "a", "b.txt": "off main" })], files(made.sha))), false, "a merge of something the base does not hold");
  assert.equal(await is(made.sha, tip), false, "not an update of that commit");
  assert.deepEqual(Object.keys(repo.refs).filter((ref) => ref.includes("vera-check")), [], "no branch made to compare is left");
  assert.equal(sha("vera/app-1"), made.sha);
});

test("a base that conflicts is said to, with the files both changed", async () => {
  const { github, push, open } = fakeRepository();
  const approved = push("vera/app-1", { "a.txt": "mine", "c.txt": "new" });
  const number = open("vera/app-1");
  push("main", { "a.txt": "theirs", "b.txt": "theirs" });
  const drift = await github.drift("acme/app", "main", approved);
  assert.equal(drift.behind, 1);
  assert.deepEqual(await github.mergeInto("acme/app", "vera/app-1", drift.tip, "Merge main"), { conflict: true });
  assert.deepEqual(await github.changedByBoth("acme/app", number, drift.fork, drift.tip), ["a.txt"]);
});

test("an error of the API is thrown, never read as no pull request", async () => {
  const failing = (body, status = 200) => createGitHub({ token: () => "t", fetch: async () => Response.json(body, { status }) }).facts("acme/app", "b", "main");
  await assert.rejects(failing({ errors: [{ message: "rate limited" }] }), /rate limited/);
  await assert.rejects(failing({ message: "Bad credentials" }, 401), { status: 401 });
});
