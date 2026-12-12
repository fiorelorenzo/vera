// LOR-1125: what the coding agent does in an assignment (`dispatch.agent`) is the head's to set: its models by role, thinking level, memory, standing instructions and skills.
// Real tenant, real store; the executor is a recorder. A change applies to the next run, so it restarts nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ADMIN, EDITOR, READER, makeSettings } from "./test-support.mjs";

async function rejects(promise, { status, code, match }) {
  await assert.rejects(promise, (err) => {
    if (status !== undefined) assert.equal(err.status, status, `status ${err.status}: ${err.message}`);
    if (code !== undefined) assert.equal(err.code, code);
    if (match) assert.match([err.message, ...(err.problems ?? []).map((p) => p.message)].join("\n"), match);
    return true;
  });
}

const saved = (s) => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));

test("an editor sets the agent's models by role, its thinking level, memory, rules and skills in one change, and it restarts nothing", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const result = await s.settings.change(EDITOR, {
    ops: [
      { op: "set", path: ["dispatch", "agent", "models", "default"], value: "claude/claude-opus-5" },
      { op: "set", path: ["dispatch", "agent", "models", "smol"], value: "claude/claude-haiku-4-5-20251001" },
      { op: "set", path: ["dispatch", "agent", "thinking"], value: "medium" },
      { op: "set", path: ["dispatch", "agent", "memory", "enabled"], value: false },
      { op: "set", path: ["dispatch", "agent", "rules"], value: "Keep commits small." },
      { op: "set", path: ["dispatch", "agent", "skills", "ignored"], value: ["hallmark"] },
    ],
  });
  assert.equal(result.restart, "live", "the next run reads the file: there is nothing to restart");
  const dispatch = saved(s).dispatch;
  assert.deepEqual(dispatch.agent, { models: { default: "claude/claude-opus-5", smol: "claude/claude-haiku-4-5-20251001" }, thinking: "medium", memory: { enabled: false }, rules: "Keep commits small.", skills: { ignored: ["hallmark"] } });
  assert.equal(dispatch.branchPrefix, "dispatch", "the rest of dispatch is as it was");
  const state = await s.settings.state(READER);
  assert.equal(state.config.dispatch.agent.models.default, "claude/claude-opus-5", "anyone who reads the settings sees them");
});

test("a model the installation does not offer is refused at save, in words, and nothing is written", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  const head = await s.store.head();
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "agent", "models", "plan"], value: "claude/claude-does-not-exist" }] }), { status: 422, code: "invalid", match: /dispatch\.agent\.models\.plan: the provider "claude" does not offer the model "claude-does-not-exist"/ });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "agent", "models", "plan"], value: "nobody/claude-opus-5" }] }), { status: 422, code: "invalid", match: /provider this installation does not have/ });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "agent", "models", "clever"], value: "claude/claude-opus-5" }] }), { status: 422, code: "invalid" });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "agent", "thinking"], value: "extreme" }] }), { status: 422, code: "invalid" });
  assert.equal(await s.store.head(), head, "nothing was committed");
});

test("a model a role of the agent still uses cannot be taken away from the providers' lists, and the rest of dispatch stays the operator's", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "agent", "models", "commit"], value: "claude/claude-sonnet-5" }] });
  const cfg = (await s.settings.state(ADMIN)).config;
  const at = cfg.models.providers[0].models.findIndex((m) => m.id === "claude-sonnet-5");
  await rejects(s.settings.change(ADMIN, { ops: [{ op: "unset", path: ["models", "providers", 0, "models", at] }] }), { status: 422, code: "invalid", match: /the coding agent's "commit" model still uses claude\/claude-sonnet-5/ });
  await rejects(s.settings.change(EDITOR, { ops: [{ op: "set", path: ["dispatch", "port"], value: 9000 }] }), { status: 403 });
});

test("a person who may only read the settings cannot change the agent's", async (t) => {
  const s = await makeSettings();
  t.after(s.cleanup);
  await rejects(s.settings.change(READER, { ops: [{ op: "set", path: ["dispatch", "agent", "thinking"], value: "low" }] }), { status: 403 });
});
