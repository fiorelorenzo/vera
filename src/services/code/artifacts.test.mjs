import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactExists } from "./artifacts.mjs";

test("a proof is an artifact with a manifest, and an id is never read as a path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "code-artifacts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "shots"));
  writeFileSync(join(dir, "shots", "manifest.json"), "{}");
  writeFileSync(join(dir, "manifest.json"), "{}");
  const exists = artifactExists(dir);
  assert.equal(await exists("shots"), true);
  assert.equal(await exists("other"), false);
  assert.equal(await exists("."), false);
  assert.equal(await exists("shots/../shots"), false);
});
