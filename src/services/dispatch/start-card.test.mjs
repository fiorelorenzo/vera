// LOR-710: the start tools return an MCP `structuredContent` card beside their text, so the head can draw the start of an
// agent as a card and keep it current. Runs are dry runs (`DISPATCH_DRY_RUN=1`): no worktree, worker or Linear call.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-card-"));
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, ".local/state/agent-pickup/runs"), { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, DISPATCH_DRY_RUN: "1", ASSISTANT_IDENTITY_KEY_FILE: keyFile });
// The detached materializer a dry run starts is a child of this test process: it must not inherit the runner's test context.
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");

const alice = { userId: USERS.alice.uid, email: USERS.alice.email, isOwner: false, via: "identity" };
const C1 = "11111111-1111-4111-8111-111111111111";
const C4 = "44444444-4444-4444-8444-444444444444";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

after(() => rmSync(home, { recursive: true, force: true }));

test("a start returns a card: the run, what it is for, where it works and in which conversation", () => {
  const a = dispatch.dispatchTask({ repo: "any", task: "Fix the login form.\nIt loses the cursor.", caller: alice, conversationId: C1 });
  const card = dispatch.startCard(a.identifier);
  assert.deepEqual(Object.keys(card).sort(), ["branch", "conversationId", "identifier", "kind", "repo", "runId", "state", "title"]);
  assert.deepEqual([card.identifier, card.kind, card.title, card.state, card.conversationId, card.branch], [a.identifier, "task", "Fix the login form.", "starting", C1, a.branch]);
  assert.equal(card.runId, a.runId);
  assert.equal(dispatch.startCard("task-missing"), null);
});

// --- over HTTP ------------------------------------------------------------------------------------

let child;
let base;
let token;
const rpc = async (path, method, params, { session, who } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...(who ? identityHeader(who, "dispatch") : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: res.status === 200 ? await res.json() : null };
};
/** A tools/call as `who`; `meta` is the call's own `_meta` (LibreChat sends the conversation there). */
const call = async (path, name, args, who, meta) => {
  const session = (await rpc(path, "initialize", {}, { who })).session;
  const out = await rpc(path, "tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { session, who });
  return out.body?.result ? { status: 200, isError: out.body.result.isError, data: out.body.result.content[0].text, structured: out.body.result.structuredContent } : out;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));

test("dispatch_repo_task returns its text and a structured card with the conversation it was asked in", async () => {
  const out = await call("/mcp", "dispatch_repo_task", { repo: "any", task: "Rename the button." }, USERS.alice, { "librechat/conversationId": C4 });
  assert.equal(out.isError, false, out.data);
  const text = JSON.parse(out.data);
  assert.equal(text.identifier, out.structured.identifier, "the text stays");
  assert.deepEqual(Object.keys(out.structured).sort(), ["branch", "conversationId", "identifier", "kind", "repo", "runId", "state", "title"]);
  assert.deepEqual([out.structured.kind, out.structured.title, out.structured.conversationId, out.structured.state], ["task", "Rename the button.", C4, "starting"]);
  assert.ok(out.structured.runId);
  // And it is in the conversation's list at once, for the person who asked and nobody else.
  const mine = JSON.parse((await call("/head", "head_list_runs", { conversationId: C4 }, USERS.alice)).data);
  assert.ok(mine.some((r) => r.identifier === text.identifier));
  assert.deepEqual(JSON.parse((await call("/head", "head_list_runs", { conversationId: C4 }, USERS.bob)).data), []);
});
