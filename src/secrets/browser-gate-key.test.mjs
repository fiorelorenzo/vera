import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBrowserGateKey, readBrowserGateKey, browserGateKeyFile, browserGateKeyMatches } from "./browser-gate-key.mjs";

test("the key is created once as 64 hex characters in a 0600 file, and a second call returns the same one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = ensureBrowserGateKey(join(dir, "state"));
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(statSync(browserGateKeyFile(join(dir, "state"))).mode & 0o777, 0o600);
  assert.equal(ensureBrowserGateKey(join(dir, "state")), key);
  assert.equal(readBrowserGateKey(browserGateKeyFile(join(dir, "state"))), key);
});

test("an absent or too short key file reads as no key", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gate-key-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(readBrowserGateKey(join(dir, "none")), null);
  writeFileSync(join(dir, "short"), "abc\n");
  assert.equal(readBrowserGateKey(join(dir, "short")), null);
});

test("only the exact key matches, whatever the presented value looks like", () => {
  const key = "a".repeat(64);
  assert.equal(browserGateKeyMatches(key, key), true);
  for (const bad of ["", "a".repeat(63), "b".repeat(64), undefined, null, ["a".repeat(64)], 5]) assert.equal(browserGateKeyMatches(bad, key), false, String(bad));
  assert.equal(browserGateKeyMatches(key, ""), false);
  assert.equal(browserGateKeyMatches(key, undefined), false);
});
