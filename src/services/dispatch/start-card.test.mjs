// The start tools return an MCP `structuredContent` card beside their text, so the head can draw the start of an
// agent as a card and keep it current. Runs are dry runs (`DISPATCH_DRY_RUN=1`): no worktree, worker or Linear call.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEY, USERS, writeTenant } from "./multi-user.fixture.mjs";

const home = mkdtempSync(join(tmpdir(), "dispatch-card-"));
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, ".local/state/agent-pickup/runs"), { recursive: true });
const tenantDir = join(home, "tenant");
writeTenant(tenantDir);
const keyFile = join(home, "identity.key");
writeFileSync(keyFile, `${KEY}\n`);
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), VERA_TENANT_DIR: tenantDir, DISPATCH_DRY_RUN: "1", VERA_IDENTITY_KEY_FILE: keyFile });
// The detached materializer a dry run starts is a child of this test process: it must not inherit the runner's test context.
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");

const alice = { userId: USERS.alice.uid, email: USERS.alice.email, isOwner: false, via: "identity" };
const C1 = "11111111-1111-4111-8111-111111111111";

after(() => rmSync(home, { recursive: true, force: true }));

test("a start returns a card: the run, what it is for, where it works and in which conversation", () => {
  const a = dispatch.dispatchTask({ repo: "any", task: "Fix the login form.\nIt loses the cursor.", caller: alice, conversationId: C1 });
  const card = dispatch.startCard(a.identifier);
  assert.deepEqual(Object.keys(card).sort(), ["branch", "conversationId", "identifier", "kind", "repo", "runId", "state", "title"]);
  assert.deepEqual([card.identifier, card.kind, card.title, card.state, card.conversationId, card.branch], [a.identifier, "task", "Fix the login form.", "starting", C1, a.branch]);
  assert.equal(card.runId, a.runId);
  assert.equal(dispatch.startCard("task-missing"), null);
});
