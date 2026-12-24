import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keptTenant } from "./tenant-read.mjs";

const TEXT = readFileSync(fileURLToPath(new URL("../../tenant/tenant.homebase.fixture.yaml", import.meta.url)), "utf8");

test("a changed tenant file is checked again, however small the change", () => {
  assert.equal(keptTenant(TEXT).owner.name, "Sam");
  assert.equal(keptTenant(TEXT.replace("name: Sam", "name: Kim")).owner.name, "Kim");
  assert.equal(keptTenant(TEXT).owner.name, "Sam");
});

test("what one caller does to its tenant does not reach the next", () => {
  const first = keptTenant(TEXT);
  const voices = first.voices.length;
  first.owner.name = "Changed";
  first.voices.length = 0;
  const second = keptTenant(TEXT);
  assert.equal(second.owner.name, "Sam");
  assert.equal(second.voices.length, voices);
});

test("a file that does not load throws every time, and the next good one loads", () => {
  keptTenant(TEXT);
  const broken = `${TEXT}\nid: [`;
  assert.throws(() => keptTenant(broken), /not valid YAML/);
  assert.throws(() => keptTenant(broken), /not valid YAML/);
  assert.equal(keptTenant(TEXT).id, "homebase");
});
