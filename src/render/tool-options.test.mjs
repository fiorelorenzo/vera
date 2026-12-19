import { test } from "node:test";
import assert from "node:assert/strict";
import { buildToolOptions } from "./tool-options.mjs";

const MOUNTED = ["a_mcp_s", "b_mcp_s", "c_mcp_s"];
const EAGER = ["a_mcp_s"];

test("deferred puts describe_intent on the deferred keys only, never on an eager one", () => {
  const options = buildToolOptions({ describeIntent: "deferred" }, MOUNTED, EAGER);
  assert.deepEqual(options, {
    b_mcp_s: { defer_loading: true, describe_intent: true },
    c_mcp_s: { defer_loading: true, describe_intent: true },
  });
});

test("true keeps the wildcard and false adds nothing", () => {
  assert.deepEqual(buildToolOptions({ describeIntent: true }, MOUNTED, EAGER)["*"], { describe_intent: true });
  assert.deepEqual(buildToolOptions({ describeIntent: false }, MOUNTED, EAGER), {
    b_mcp_s: { defer_loading: true },
    c_mcp_s: { defer_loading: true },
  });
});
