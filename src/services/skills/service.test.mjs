// The service syncs the scopes at start, reports the libraries on /status, and gives every chat tool the
// authorizer it needs: a call with no signed identity is refused.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createService } from "./service.mjs";
import { personActor } from "./store.mjs";

const OWNER = "64f0a1b2c3d4e5f600000001";

function rig(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "skills-service-"));
  const agentsFile = join(root, "agents.json");
  writeFileSync(agentsFile, JSON.stringify({ chat: "agent-chat" }));
  const docs = { "agent-chat": { id: "agent-chat" } };
  const order = [];
  const mongo = {
    db: async () => ({
      collection: (name) => ({
        find: () => ({ toArray: async () => (order.push(`read ${name}`), []) }),
        findOne: async ({ id }) => (order.push("scope"), docs[id]),
        updateOne: async ({ id }, { $set }) => Object.assign(docs[id], $set),
      }),
    }),
  };
  const tenant = { id: "t", voices: [{ id: "chat", label: "Chat" }], access: { owner: "owner@example.com", ownerUserId: OWNER }, skills: { learner: {}, limits: {} }, skillTrees: { head: false }, ...extra };
  const service = createService({ tenant, dir: join(root, "repo"), remote: null, agentsFile, learnerStatePath: join(root, "l.json"), learnerLogPath: join(root, "l.log"), mongo, complete: null, authorize: () => ({ ok: false, status: 401, reason: "x" }), repoRoot: root });
  return { service, order, root, docs, agentsFile, done: () => (service.stop(), rmSync(root, { recursive: true, force: true })) };
}

test("start syncs the scopes first; /status carries the libraries", async () => {
  const r = rig();
  try {
    await r.service.store.init();
    await r.service.store.library(OWNER).write({ name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read.", body: "Read the check.", audience: { voices: ["chat"], agents: false }, origin: "authored" }, personActor(OWNER));
    r.order.length = 0;
    await r.service.start();
    const status = await r.service.status();
    assert.deepEqual(status.libraries, { people: 1, skills: 1, broken: [] });
    assert.ok(r.order.includes("scope"), "the scope sync ran at start");
  } finally {
    r.done();
  }
});

test("a library skill that does not parse is on /status, named by person and skill", async () => {
  const r = rig();
  try {
    await r.service.store.init();
    await r.service.store.library(OWNER).write({ name: "checking-ci-before-merge", description: "Use when a change is about to be merged and the CI status has not been read.", body: "Read.", audience: { voices: ["chat"], agents: false }, origin: "authored" }, personActor(OWNER));
    writeFileSync(join(r.service.store.dir, "people", OWNER, "skills", "checking-ci-before-merge", "SKILL.md"), "not a skill file\n");
    const status = await r.service.status();
    assert.equal(status.libraries.broken.length, 1);
    assert.equal(status.libraries.broken[0].key, OWNER);
    assert.equal(status.libraries.broken[0].name, "checking-ci-before-merge");
    assert.match(status.libraries.broken[0].error, /frontmatter/);
  } finally {
    r.done();
  }
});

test("the chat tools refuse a call that names nobody", async () => {
  const r = rig();
  try {
    const out = await r.service.tools.call("list_skills", {}, { conversationId: null, headers: {} });
    assert.equal(out.isError, true);
    assert.match(out.text, /names no valid person/);
    execFileSync("git", ["--version"]);
  } finally {
    r.done();
  }
});

test("a sync that writes a new voice's agent into agents.json is scoped at once, not at the next pass", async () => {
  const r = rig({ voices: [{ id: "chat", label: "Chat" }, { id: "acme", label: "Acme" }] });
  try {
    await r.service.start();
    assert.deepEqual((await r.service.status()).scope.missing, ["acme"], "no agent for the new voice yet");
    r.docs["agent-acme"] = { id: "agent-acme" };
    // The sync rewrites the file in place; give the mtime a second so a coarse clock still sees the change.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    writeFileSync(r.agentsFile, JSON.stringify({ chat: "agent-chat", acme: "agent-acme" }));
    const deadline = Date.now() + 5000;
    while ((await r.service.status()).scope.missing.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual((await r.service.status()).scope.missing, []);
  } finally {
    r.done();
  }
});
