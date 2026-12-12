// An installation that serves its agents from no pool gives them the Anthropic key (`containerHarness.workerEnv`). Dispatch's readiness check counts that key as omp's, and
// refuses an installation that has nothing, with one sentence.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildTenant, tenantFiles } from "../../install/scaffold.mjs";

const OWNER = { userId: "u-owner", email: "owner@assistant.example.test" };
const home = mkdtempSync(join(tmpdir(), "dispatch-key-"));
const tenantDir = join(home, "tenant");
const clients = join(home, "clients");
mkdirSync(join(home, ".cache/tmp"), { recursive: true });
mkdirSync(join(home, ".local/state/agent-pickup/runs"), { recursive: true });

const tenant = buildTenant({ domain: "assistant.example.test", adminEmail: OWNER.email, adminUserId: OWNER.userId, features: "standard" });
for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
  mkdirSync(dirname(join(tenantDir, rel)), { recursive: true });
  writeFileSync(join(tenantDir, rel), text);
}
const credentials = join(clients, tenant.id);
mkdirSync(credentials, { recursive: true });
// Every assignment runs in a container of the worker image: the installation has one (the dispatch service's environment names it).
// No pool: the subscription proxy is off and there is no agents' bridge, so the installation's keys are all omp has.
Object.assign(process.env, { HOME: home, TMPDIR: join(home, ".cache/tmp"), ASSISTANT_TENANT_DIR: tenantDir, ASSISTANT_CLIENTS_DIR: clients, ASSISTANT_AGENT_IMAGE: "assistant-worker:test", ASSISTANT_AGENT_NETWORK: "assistant-agents-test" });
delete process.env.ASSISTANT_AGENT_SOCKETS;
delete process.env.DISPATCH_DRY_RUN;
delete process.env.NODE_TEST_CONTEXT;
const dispatch = await import("./dispatch.mjs");
after(() => rmSync(home, { recursive: true, force: true }));

const owner = { ...OWNER, isOwner: true, via: "identity" };
const NO_KEY = /omp has no key to spend: this installation does not serve agents from the subscription pool and sets no API key for it\./;
const keyFile = join(credentials, tenant.credentials.ANTHROPIC_API_KEY);

/** The readiness refusal of a task reservation or of a research one, or null when it got past it (a task with no repository here is stopped by a later step; a research run that got past
 * it would start one, so only the refusals are asked of research). */
const refusal = (kind) => {
  try {
    if (kind === "research") dispatch.dispatchResearch({ question: "what?", caller: owner });
    else dispatch.dispatchTask({ repo: "any", task: "do the thing", caller: owner });
  } catch (err) {
    return /no key to spend|no account to spend|not installed|not signed in/.test(err.message) ? err.message : null;
  }
  return null;
};

test("an installation with an Anthropic key is ready: the key is what omp spends", () => {
  writeFileSync(keyFile, "sk-ant-test-key\n");
  assert.equal(refusal("task"), null);
});

test("an installation with nothing is refused, with the same sentence, for a task and for research alike", () => {
  rmSync(keyFile, { force: true });
  assert.match(refusal("task"), NO_KEY);
  assert.match(refusal("research"), NO_KEY);
});

test("an empty key file is no key", () => {
  writeFileSync(keyFile, "\n");
  assert.match(refusal("task"), NO_KEY);
});
