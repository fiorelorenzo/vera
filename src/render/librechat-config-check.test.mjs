import test from "node:test";
import assert from "node:assert/strict";
import { modelSpecCount, toolApprovalEnabled } from "./librechat-config-check.mjs";

const withApproval = (value) => `endpoints:\n  agents:\n    toolApproval:\n      enabled: ${value}\n`;

test("tool approval counts as on only when the config says true, not a YAML 1.1 yes or a missing key", () => {
  assert.equal(toolApprovalEnabled(withApproval("true")), true);
  assert.equal(toolApprovalEnabled(withApproval("false")), false);
  assert.equal(toolApprovalEnabled(withApproval("yes")), false);
  assert.equal(toolApprovalEnabled(withApproval("'true'")), false);
  assert.equal(toolApprovalEnabled("endpoints:\n  agents: {}\n"), false);
  assert.throws(() => toolApprovalEnabled("endpoints: [\n"));
});

test("a config about to be written must parse and offer at least one model spec", () => {
  assert.equal(modelSpecCount("modelSpecs:\n  list:\n    - name: a\n    - name: b\n"), 2);
  assert.throws(() => modelSpecCount("modelSpecs:\n  list: []\n"), /modelSpecs.list is empty/);
  assert.throws(() => modelSpecCount("version: 1\n"), /modelSpecs.list is empty/);
  assert.throws(() => modelSpecCount("modelSpecs: [\n"));
});
