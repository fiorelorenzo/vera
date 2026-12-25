import { test } from "node:test";
import assert from "node:assert/strict";
import { compileRun } from "./compile.mjs";
import { RunRefused } from "./refused.mjs";
import { modelProblems, parseSchema, schemaProblems } from "./schema.mjs";

const defaults = { models: { roles: { default: "anthropic/sonnet:high", smol: "anthropic/haiku" } }, limits: { maxCostUsd: 5, wallClockMin: 90 } };

test("a project's values win over the installation's, a card type's model over both, and the advisor is written with its model", () => {
  const run = compileRun({
    defaults,
    project: { models: { roles: { advisor: "openai/opus" }, byCardType: { bug: { default: "anthropic/opus" } } }, advisor: { enabled: true }, limits: { maxCostUsd: 2 }, settings: { "compaction.thresholdPercent": 60, retry: { maxRetries: 3 } } },
    cardType: "bug",
  });
  assert.deepEqual(run.models, { default: "anthropic/opus", smol: "anthropic/haiku" });
  assert.deepEqual([run.advisorModel, run.reviewers.map((r) => [r.name, r.reviewMode])], ["openai/opus", [["vera-reviewer", "agent-end"]]]);
  assert.deepEqual(run.settings, { compaction: { thresholdPercent: 60 }, retry: { maxRetries: 3 } });
  assert.deepEqual([run.maxCostUsd, run.wallClockMs], [2, 90 * 60_000]);
  assert.deepEqual(compileRun({ defaults: { ...defaults, settings: null } }).reviewers, [], "an empty `settings:` of a YAML file");
  const chains = { "anthropic/claude-sonnet-4.5": ["openai/gpt-5.5"] };
  const layered = compileRun({ defaults: { ...defaults, settings: { retry: { maxRetries: 3 } } }, project: { settings: { "retry.fallbackChains": chains, "retry.maxRetries": 1 } } });
  assert.deepEqual(layered.settings, { retry: { maxRetries: 1, fallbackChains: chains } }, "a record's own dotted keys are not split");
});

test("an unknown key, a wrong value or a setting of Vera's own stops the compilation and is named", () => {
  const refused = (project, says) => assert.throws(() => compileRun({ defaults, project }), (error) => error instanceof RunRefused && says.test(error.message));
  refused({ advisr: {} }, /advisr is not a setting/);
  refused({ limits: { maxCost: 1 } }, /limits\.maxCost is not a setting/);
  refused({ limits: { maxCostUsd: -1 } }, /limits\.maxCostUsd/);
  refused({ models: { roles: { fast: "a/b" } } }, /models\.roles\.fast is not a role/);
  refused({ models: { roles: { slow: "opus" } } }, /models\.roles\.slow is "opus"/);
  for (const model of ["claude/opus", "google/g", "anthropic/", 5]) refused({ models: { roles: { slow: model } } }, /models\.roles\.slow is /);
  refused({ models: { byCardType: { bug: { task: "google/g" } } } }, /models\.byCardType\.bug\.task is "google\/g"/);
  refused({ advisor: { enabled: true } }, /models\.roles\.advisor is not set/);
  refused({ advisor: { cadence: "often" } }, /advisor\.cadence/);
  refused({ advisor: { enabled: "true" } }, /advisor\.enabled is "true", not a boolean/);
  refused({ advisor: { instructions: ["x"] } }, /advisor\.instructions/);
  for (const settings of [{ "tools.approval.bash": "allow" }, { memory: { backend: "local" } }, { tools: { approvalMode: "yolo" } }, { "mcp.enableProjectConfig": true }, { disabledProviders: [] }, { mcp: true }]) {
    refused({ settings }, /set by Vera/);
  }
  assert.throws(() => compileRun({}), /models\.roles\.default is not set/);
});

const LIST = `Settings:

[tools]
  tools.approvalMode = yolo (always-ask|always-ask-cached|write|yolo)
  compaction.enabled = true (boolean)
  retry.maxRetries = 10 (number)
  composer.bar = ["mode (x)"] (array)
`;

test("what omp lists is what an overlay may say: an unknown key, another type or a value outside an enum is named", () => {
  const schema = parseSchema(LIST);
  assert.equal(schema.get("composer.bar"), "array");
  assert.deepEqual(schemaProblems([["tools.approvalMode", "write"], ["retry.maxRetries", 2], ["compaction.enabled", null]], schema), []);
  assert.deepEqual(schemaProblems([["tools.approvalMode", "bogus"], ["retry.maxRetries", "2"], ["advisor.enabld", true]], schema), [
    'tools.approvalMode is "bogus", not one of always-ask, always-ask-cached, write, yolo',
    'retry.maxRetries is "2", not a number',
    "omp has no setting advisor.enabld",
  ]);
});

test("a role's model and thinking level are ones the run can use, a colon in a model's own name included", () => {
  const listed = [{ selector: "a/m", thinking: ["low", "high"] }, { selector: "a/m:free", thinking: null }];
  assert.deepEqual(modelProblems({ default: "a/m:high", smol: "a/m:free", task: "a/m:off", plan: "a/m:auto" }, listed), []);
  assert.deepEqual(modelProblems({ slow: "a/other", plan: "a/m:max" }, listed), [
    "the model of the role slow, a/other, is not one this run can use",
    "the role plan asks a/m for the thinking level max, which it does not have",
  ]);
});
