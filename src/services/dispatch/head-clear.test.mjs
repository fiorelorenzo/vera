// LOR-675: a run that ended leaves the head's tray once it was opened (`seen`) or cleared (`dismissed`), and that is
// remembered ON THE RUN, so every device of the person sees the same list. Contracts:
//   - the mark persists in the run record and is returned by the head's list (`seenAt`, `dismissedAt`);
//   - it is per person: another user's run is answered as one that does not exist, and "clear all" touches only the
//     caller's runs;
//   - only a run that ended can be cleared, the call is idempotent, and `updatedAt` is not moved;
//   - a run nobody opened is left alone (a result is never lost silently);
//   - the `/head` surface carries the two tools and `/mcp` does not.
// Every path is a fresh $HOME (dispatch.mjs reads its state directory at import).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KEY, USERS, writeTenant, identityHeader } from "./multi-user.fixture.mjs";
import { startListeningServer } from "../../shared/listening-server.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(join(tmpdir(), "dispatch-clear-"));
const RUNS = join(home, ".local/state/agent-pickup/runs");
mkdirSync(RUNS, { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
Object.assign(process.env, { HOME: home, ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_IDENTITY_KEY_FILE: keyFile });
const dispatch = await import("./dispatch.mjs");

const caller = (who) => ({ userId: who.uid, email: who.email, isOwner: false, via: "identity" });
const alice = caller(USERS.alice);
const bob = caller(USERS.bob);
const readRun = (identifier) => JSON.parse(readFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), "utf8"));
const writeRun = (identifier, who, extra = {}) =>
  writeFileSync(join(RUNS, `${identifier.toLowerCase()}.json`), JSON.stringify({ identifier, kind: "task", state: "finished", startedAt: "2026-10-15T10:00:00.000Z", finishedAt: "2026-10-15T10:05:00.000Z", updatedAt: "2026-10-15T10:05:00.000Z", userId: who.userId, ...extra }));
const row = (identifier, who) => dispatch.listRuns({ forHead: true, caller: who }).find((r) => r.identifier === identifier);

after(() => rmSync(home, { recursive: true, force: true }));

test("opening a finished run marks it seen on the record, and the head's list carries the mark", () => {
  writeRun("task-seen", alice);
  assert.deepEqual([row("task-seen", alice).seenAt, row("task-seen", alice).dismissedAt], [null, null], "unseen until someone opens it");

  const out = dispatch.clearRun("task-seen", { as: "seen", caller: alice });

  assert.deepEqual([out.ok, out.changed], [true, true]);
  assert.ok(readRun("task-seen").seenAt, "persisted in the run record");
  assert.equal(readRun("task-seen").dismissedAt, undefined);
  assert.ok(row("task-seen", alice).seenAt);
  assert.equal(readRun("task-seen").updatedAt, "2026-10-15T10:05:00.000Z", "the report window is counted from the end, not from the mark");
});

test("dismissing is its own mark, and both calls are idempotent", () => {
  writeRun("task-dismiss", alice);
  const first = dispatch.clearRun("task-dismiss", { as: "dismissed", caller: alice });
  const stamp = readRun("task-dismiss").dismissedAt;
  const again = dispatch.clearRun("task-dismiss", { as: "dismissed", caller: alice });

  assert.deepEqual([first.changed, again.changed], [true, false]);
  assert.equal(readRun("task-dismiss").dismissedAt, stamp, "the second call did not rewrite the mark");
});

test("a run that is still going cannot be cleared, and neither can an unknown mark or run", () => {
  writeRun("task-live", alice, { state: "running", finishedAt: null });
  const code = (id, as, who = alice) => dispatch.clearRun(id, { as, caller: who }).code;
  assert.equal(code("task-live", "seen"), "live");
  assert.equal(readRun("task-live").seenAt, undefined);
  assert.equal(code("task-seen", "gone"), "invalid");
  assert.equal(code("task-nope", "seen"), "not-found");
});

test("it is per person: another user's run is not found, and nothing of it changes", () => {
  writeRun("task-alices", alice);
  const out = dispatch.clearRun("task-alices", { as: "dismissed", caller: bob });
  assert.deepEqual([out.ok, out.code], [false, "not-found"]);
  assert.equal(readRun("task-alices").dismissedAt, undefined);
  assert.equal(row("task-alices", bob), undefined, "and it is not in Bob's list at all");
  assert.equal(row("task-alices", alice).dismissedAt, null);
});

test("clear all finished dismisses the caller's ended runs only, and leaves live, opened and other people's runs", () => {
  writeRun("task-a-old", alice);
  writeRun("task-a-seen", alice, { seenAt: "2026-10-16T09:00:00.000Z" });
  writeRun("task-a-live", alice, { state: "running", finishedAt: null });
  writeRun("task-b-old", bob);

  const out = dispatch.clearFinishedRuns({ caller: alice });

  assert.ok(out.cleared.includes("task-a-old"));
  assert.ok(!out.cleared.some((id) => ["task-a-seen", "task-a-live", "task-b-old"].includes(id)));
  assert.ok(readRun("task-a-old").dismissedAt);
  assert.equal(readRun("task-a-seen").dismissedAt, undefined, "an opened run keeps its own mark");
  assert.equal(readRun("task-a-live").dismissedAt, undefined);
  assert.equal(readRun("task-b-old").dismissedAt, undefined, "Bob's run is not Alice's to clear");
});

test("a finished run nobody opened is still listed after days, with its report window kept (it is never cleared by time here)", () => {
  const endedThreeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
  writeRun("task-unseen", alice, { finishedAt: endedThreeDaysAgo, updatedAt: endedThreeDaysAgo });
  const listed = row("task-unseen", alice);
  assert.ok(listed, "listed");
  assert.deepEqual([listed.seenAt, listed.dismissedAt], [null, null]);
});

// --- the /head surface over HTTP ---------------------------------------------------------------

let child;
let base;
let token;
const rpc = async (path, method, params, session, who) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...(who ? identityHeader(who, "dispatch") : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, session: res.headers.get("mcp-session-id"), body: res.status === 200 ? await res.json() : null };
};
const call = async (path, name, args, who) => {
  const session = (await rpc(path, "initialize", {}, undefined, who)).session;
  const out = await rpc(path, "tools/call", { name, arguments: args }, session, who);
  return out.body?.result ? { isError: out.body.result.isError, data: out.body.result.content[0].text } : out;
};

before(async () => {
  const started = await startListeningServer({ script: join(HERE, "server.mjs"), portEnv: "DISPATCH_PORT", env: { HOME: home, ASSISTANT_CLIENTS_DIR: join(home, "clients") } });
  child = started.child;
  base = started.base;
  token = readFileSync(join(home, "clients", "homebase", "dispatch.token"), "utf8").trim();
});
after(() => child?.kill("SIGTERM"));

test("/head carries the two clear tools for a person, and /mcp (the model's door) refuses them", async () => {
  writeRun("task-http-clear", alice);
  const viaModel = await call("/mcp", "head_clear_run", { identifier: "task-http-clear", as: "dismissed" }, USERS.alice);
  assert.equal(viaModel.isError, true);
  assert.match(viaModel.data, /unknown tool/);
  assert.equal(readRun("task-http-clear").dismissedAt, undefined);

  const viaHead = JSON.parse((await call("/head", "head_clear_run", { identifier: "task-http-clear", as: "dismissed" }, USERS.alice)).data);
  assert.equal(viaHead.ok, true);
  assert.ok(readRun("task-http-clear").dismissedAt);

  const asBob = JSON.parse((await call("/head", "head_clear_run", { identifier: "task-http-clear", as: "seen" }, USERS.bob)).data);
  assert.deepEqual([asBob.ok, asBob.code], [false, "not-found"]);

  writeRun("task-http-all", alice);
  const all = JSON.parse((await call("/head", "head_clear_finished_runs", {}, USERS.alice)).data);
  assert.ok(all.cleared.includes("task-http-all"));
});
