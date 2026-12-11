// LOR-638: a dispatched worker reaches its person's archive through the memory gate with a token of its own.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTenant } from "@assistant/core/tenant.mjs";
import { lookupRunToken } from "@assistant/memory/run-tokens.mjs";
import { writeTenant } from "./multi-user.fixture.mjs";
import { gateOrigin, hasPersonalMemory, issueRunMemory, memoryStage, projectTag, revokeRunMemory, runsHaveMemory } from "./run-memory.mjs";
import { renderMemorySection } from "./memory-section.mjs";

const home = mkdtempSync(join(tmpdir(), "run-memory-"));
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const tenant = loadTenant(tenantDir);
const runsDir = join(home, "memory-runs");
after(() => rmSync(home, { recursive: true, force: true }));

const issue = (record, identifier = "LOR-1") => issueRunMemory({ tenant, record, identifier, runsDir });

test("the owner's run reads and writes the owner's bank, and an issue or repo run tags its writes with the repository", () => {
  const forIssue = issue({ kind: "issue", repoName: "Assistant" });
  assert.equal(forIssue.bank, "homebase");
  assert.equal(forIssue.url, `http://127.0.0.1:8333/mcp/homebase/`);
  assert.deepEqual(lookupRunToken({ runsDir, token: forIssue.token }), { bank: "homebase", tags: ["project:assistant"] });
  const forTask = issue({ kind: "task", repoName: "Initech_Automation", userId: "u-owner", ownerRun: true }, "TASK-1");
  assert.deepEqual(lookupRunToken({ runsDir, token: forTask.token }), { bank: "homebase", tags: ["project:initech_automation"] });
});

test("a run dispatched by a non-owner gets <identity>-<user key>", () => {
  const memory = issue({ kind: "task", repoName: "demo", userId: "u-alice", ownerRun: false }, "TASK-2");
  assert.equal(memory.bank, "homebase-u-alice");
  assert.equal(memory.url, "http://127.0.0.1:8333/mcp/homebase-u-alice/");
  assert.deepEqual(lookupRunToken({ runsDir, token: memory.token }), { bank: "homebase-u-alice", tags: ["project:demo"] });
  const unmarked = issue({ kind: "task", repoName: "demo", userId: "u-alice" }, "TASK-3");
  assert.equal(unmarked.bank, "homebase-u-alice", "a record that does not say the person is the owner is not the owner's");
});

test("a worker's memory address is the loopback of where the worker runs: the box's own on a devbox, the container's, behind its forwarder to the gate's socket, on the compose install", () => {
  assert.equal(gateOrigin(), "http://127.0.0.1:8333");
  const record = { kind: "task", repoName: "demo", userId: "u-alice", ownerRun: false };
  const memory = issueRunMemory({ tenant, record, identifier: "TASK-C", runsDir });
  assert.equal(memory.origin, "http://127.0.0.1:8333");
  assert.equal(memory.url, "http://127.0.0.1:8333/mcp/homebase-u-alice/");
  assert.deepEqual(lookupRunToken({ runsDir, token: memory.token }), { bank: "homebase-u-alice", tags: ["project:demo"] });
  assert.equal(memoryStage(memory).url, "http://127.0.0.1:8333");
});

test("a research run carries no project tag", () => {
  const memory = issue({ kind: "research", repoName: null }, "research-1");
  assert.deepEqual(lookupRunToken({ runsDir, token: memory.token }), { bank: "homebase", tags: [] });
});

test("revoking a run removes its tokens and leaves the others", () => {
  const a = issue({ kind: "task", repoName: "a" }, "TASK-A");
  const b = issue({ kind: "task", repoName: "b" }, "TASK-B");
  revokeRunMemory({ identifier: "TASK-A", runsDir });
  assert.equal(lookupRunToken({ runsDir, token: a.token }), null);
  assert.notEqual(lookupRunToken({ runsDir, token: b.token }), null);
});

test("a tenant with its memory feature off, or with no personal memory server, gives the run no archive", () => {
  const off = { ...tenant, features: { ...tenant.features, memory: false } };
  assert.equal(hasPersonalMemory(off), false);
  assert.equal(issueRunMemory({ tenant: off, record: { kind: "task", repoName: "x" }, identifier: "X-1", runsDir: join(home, "none") }), null);
  const bare = { ...tenant, servers: tenant.servers.filter((s) => s.memory !== "personal") };
  assert.equal(hasPersonalMemory(bare), false);
  assert.equal(existsSync(join(home, "none")), false, "nothing was written");
  assert.equal(renderMemorySection(false), "");
});

test("memory switched off in the coding agent's settings gives a run no archive and no token, while the tenant keeps its archive for everything else", () => {
  const off = { ...tenant, dispatch: { ...tenant.dispatch, agent: { ...tenant.dispatch.agent, memory: { ...tenant.dispatch.agent.memory, enabled: false } } } };
  assert.equal(hasPersonalMemory(off), true);
  assert.equal(runsHaveMemory(off), false);
  assert.equal(runsHaveMemory(tenant), true);
  assert.equal(issueRunMemory({ tenant: off, record: { kind: "task", repoName: "x" }, identifier: "X-2", runsDir: join(home, "none-agent") }), null);
  assert.equal(existsSync(join(home, "none-agent")), false, "no token was issued");
});

test("omp is given the connection to stage (the gate's origin, the run's token and the person's bank) and no MCP server", () => {
  const memory = issue({ kind: "task", repoName: "demo" }, "TASK-W");
  assert.deepEqual(memoryStage(memory), { url: "http://127.0.0.1:8333", token: memory.token, bank: "homebase" });
  assert.equal(memoryStage(null), null);
});

test("a project tag is lowercase and holds only what a tag may", () => {
  assert.equal(projectTag("My Repo"), "project:my-repo");
  assert.equal(projectTag(null), null);
  assert.equal(projectTag(""), null);
});

test("the brief says the archive is the person's and that a fact for the group is never written", () => {
  const text = renderMemorySection(true);
  assert.match(text, /archive of the person who gave you this assignment/);
  assert.match(text, /Recall before you change anything/);
  assert.match(text, /Retain the lessons/);
  assert.match(text, /never written/);
  assert.match(text, /final message/);
  assert.doesNotMatch(text, /\{\{|\u2014/);
});
