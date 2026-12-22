import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHub } from "./github.mjs";

const page = (threads, contexts, more = {}) => ({
  data: {
    repository: {
      ref: { target: { oid: "abc" } },
      pullRequests: {
        nodes: [
          { number: 9, isCrossRepository: true },
          {
            number: 7, url: "u", isDraft: false, isCrossRepository: false, reviewDecision: "CHANGES_REQUESTED", headRefOid: "abc",
            reviewThreads: { nodes: threads, pageInfo: { hasNextPage: Boolean(more.threads), endCursor: more.threads ?? null } },
            commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts, pageInfo: { hasNextPage: Boolean(more.checks), endCursor: more.checks ?? null } } } } }] },
          },
        ],
      },
    },
  },
});

test("the facts count every page of threads and checks, and never a pull request from a fork", async () => {
  const pages = [
    page([{ isResolved: false }], [{ name: "unit", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "lint", status: "IN_PROGRESS", conclusion: null }], { threads: "t1" }),
    page([{ isResolved: false }, { isResolved: true }], [{ context: "deploy", state: "ERROR" }, { name: "scan", status: "COMPLETED", conclusion: "CANCELLED" }]),
  ];
  const asked = [];
  const github = createGitHub({
    token: () => "t",
    fetch: async (_url, init) => {
      asked.push(JSON.parse(init.body).variables);
      return Response.json(pages.shift());
    },
  });
  const { head, pull } = await github.facts("acme/app", "vera/card-1", "main");
  assert.deepEqual([head, pull.number, pull.unresolvedThreads, pull.changesRequested], ["abc", 7, 2, true]);
  assert.deepEqual(pull.checks.map((check) => [check.name, check.state]), [["unit", "success"], ["lint", "pending"], ["deploy", "failure"], ["scan", "failure"]]);
  assert.equal(asked[1].threads, "t1");
});

test("an error of the API is thrown, never read as no pull request", async () => {
  const failing = (body, status = 200) => createGitHub({ token: () => "t", fetch: async () => Response.json(body, { status }) }).facts("acme/app", "b", "main");
  await assert.rejects(failing({ errors: [{ message: "rate limited" }] }), /rate limited/);
  await assert.rejects(failing({ message: "Bad credentials" }, 401), { status: 401 });
});
