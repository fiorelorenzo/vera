// The routine rules are enforced by the head from `interface.schedules`, so what the
// renderer writes there is the rule. These bounds are the ones OpenBot's routines document
// (`docs/routines.md`: 15 minute floor, 20 enabled, switch off after ten failures); the head's
// own default floor is 60 minutes and its failure threshold 5, so a renderer that dropped the
// block would silently loosen both.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { renderLibrechat } from "../render/render-librechat.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function renderedSchedules() {
  const dir = mkdtempSync(join(tmpdir(), "schedule-rules-test-"));
  try {
    writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
    return parseYaml(renderLibrechat(loadTenant(dir))).interface.schedules;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("scheduled chats are on, bounded by a floor, a cap and a failure switch-off", () => {
  const s = renderedSchedules();
  // On means an object with no `use: false` (the runtime's only stop). `use` and `create` are not rendered: they would be permission intent, written into the USER and ADMIN
  // documents at every head start over what the role sync says (`render-librechat.mjs`).
  assert.equal(typeof s, "object");
  assert.notEqual(s.use, false);
  assert.equal("use" in s || "create" in s, false);
  assert.ok(s.minIntervalMinutes >= 15, `floor ${s.minIntervalMinutes} lets a sentence schedule a polling loop`);
  assert.ok(s.maxPerUser >= 1 && s.maxPerUser <= 20, `cap ${s.maxPerUser}`);
  assert.ok(s.autoDisableAfterFailures >= 1 && s.autoDisableAfterFailures <= 10, `switch-off after ${s.autoDisableAfterFailures}`);
});
