// LOR-1120: how a run's omp is told to ask: what its person chose (the Settings service's answer, asked as them), cut to their role against the tenant file as it is now, and the strictest mode
// where the Settings service cannot say. Two people on the same installation are started with different approval.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DEFAULT_ASK } from "@assistant/core/approval.mjs";
import { buildTenant, tenantFiles } from "../install/scaffold.mjs";

const OWNER = { userId: "u-owner", email: "owner@assistant.example.test" };
const home = mkdtempSync(join(tmpdir(), "dispatch-approval-"));
const tenantDir = join(home, "tenant");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, ".local/state/agent-pickup/runs"), { recursive: true });

const tenant = buildTenant({ domain: "assistant.example.test", adminEmail: OWNER.email, adminUserId: OWNER.userId, features: "minimal" });
tenant.features.settings = true;
tenant.credentials.SETTINGS_API_KEY ??= "settings.token";
// Ann is held to `always-ask` and may name no command that never asks; Bob is in no role and holds nothing back.
tenant.roles = [{ name: "juniors", capabilities: {}, members: ["ann@example.com"], grants: ["dispatch.use"], approval: { maxMode: "always-ask", allowPatterns: false } }];
for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
  mkdirSync(dirname(join(tenantDir, rel)), { recursive: true });
  writeFileSync(join(tenantDir, rel), text);
}
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: join(home, "clients") });
delete process.env.DISPATCH_DRY_RUN;
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");
after(() => rmSync(home, { recursive: true, force: true }));

/** What the Settings route says each person chose, and who it was asked as. */
const chose = {};
const asked = [];
dispatch.useApprovalRoute({ inspect: async (person) => { asked.push(person); return chose[person.userId] ?? null; } });
const record = (userId, userEmail) => ({ identifier: "task-1", ...(userId ? { userId, userEmail } : {}) });

test("two people are started with different approval: each is asked as themself, and what each chose is what their run gets", async () => {
  chose["u-bob"] = { mode: "yolo", ask: [], allow: ["pnpm test*"], restrictedFolders: [] };
  chose["u-cat"] = { mode: "always-ask", ask: ["rm *"], allow: [], restrictedFolders: ["~/private-notes"] };
  asked.length = 0;
  const bob = await dispatch.approvalFor(record("u-bob", "bob@example.com"));
  const cat = await dispatch.approvalFor(record("u-cat", "cat@example.com"));
  assert.deepEqual(bob, chose["u-bob"]);
  assert.deepEqual(cat, chose["u-cat"]);
  assert.deepEqual(asked, [{ userId: "u-bob", email: "bob@example.com" }, { userId: "u-cat", email: "cat@example.com" }]);
});

test("a person's role cuts what they chose, against the tenant file as it is now: a mode looser than the cap is the cap, and commands that never ask are not applied", async () => {
  chose["u-ann"] = { mode: "yolo", ask: [], allow: ["pnpm test*"], restrictedFolders: [] };
  const ann = await dispatch.approvalFor(record("u-ann", "ann@example.com"));
  assert.deepEqual(ann, { mode: "always-ask", ask: [], allow: [], restrictedFolders: [] });
});

test("when the Settings service cannot say, the run asks for every write and command, whatever the default is, and keeps the default's lists", async () => {
  delete chose["u-bob"];
  const bob = await dispatch.approvalFor(record("u-bob", "bob@example.com"));
  assert.deepEqual(bob, { mode: "always-ask", ask: [...DEFAULT_ASK], allow: [], restrictedFolders: [] });
});

test("a run that names no person is the owner's, asked as the owner", async () => {
  chose[OWNER.userId] = { mode: "write", ask: [], allow: [], restrictedFolders: [] };
  asked.length = 0;
  assert.deepEqual(await dispatch.approvalFor(record()), chose[OWNER.userId]);
  assert.deepEqual(asked, [{ userId: OWNER.userId, email: OWNER.email }]);
});
