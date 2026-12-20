import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { FIXTURE, render } from "./settings-restart-classes.mjs";

test("the committed restart classes the head's save bar is checked against are the service's current ones", () => {
  assert.equal(
    readFileSync(FIXTURE, "utf8"),
    render(),
    "run `node tools/settings-restart-classes.mjs --write` and commit apps/librechat/client/src/components/TenantSettings/__tests__/restart-classes.json",
  );
});
