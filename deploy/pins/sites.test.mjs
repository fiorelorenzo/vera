import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { groupNames, readPins, rewritePins } from "./sites.mjs";

const D1 = "a".repeat(64);
const D2 = "b".repeat(64);

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), "pins-sites-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

const tool = {
  id: "demo",
  sites: [
    { file: "compose.yml", pattern: "demo:(?<version>[0-9.]+)@sha256:(?<digest>[0-9a-f]{64})" },
    { file: "Dockerfile", pattern: "^ARG DEMO_VERSION=(?<version>\\S+)$" },
  ],
};

test("a pattern that occurs on several lines of a file is read once and rewritten everywhere, and only its groups change", () => {
  const compose = `a: image: demo:1.0.0@sha256:${D1}\nb: GUARD=x,demo:1.0.0@sha256:${D1},y\n`;
  const root = repo({ "compose.yml": compose, Dockerfile: "FROM x\nARG DEMO_VERSION=1.0.0\nARG OTHER=1.0.0\n" });
  assert.deepEqual(readPins(tool, root).values, { version: "1.0.0", digest: D1 });
  const changed = rewritePins(tool, root, { version: "1.1.0", digest: D2 });
  assert.equal(readFileSync(join(root, "compose.yml"), "utf8"), `a: image: demo:1.1.0@sha256:${D2}\nb: GUARD=x,demo:1.1.0@sha256:${D2},y\n`);
  assert.equal(readFileSync(join(root, "Dockerfile"), "utf8"), "FROM x\nARG DEMO_VERSION=1.1.0\nARG OTHER=1.0.0\n", "a line the pattern does not describe is not touched, whatever it says");
  assert.deepEqual([...changed.keys()], ["compose.yml", "Dockerfile"]);
  assert.deepEqual(changed.get("Dockerfile"), [{ name: "version", from: "1.0.0", to: "1.1.0" }]);
});

test("a value already at its new value is not a change", () => {
  const root = repo({ "compose.yml": `demo:1.1.0@sha256:${D2}\n`, Dockerfile: "ARG DEMO_VERSION=1.1.0\n" });
  assert.equal(rewritePins(tool, root, { version: "1.1.0", digest: D2 }).size, 0);
});

test("two places that disagree about a value are refused with both named: the pin was moved by hand in one of them", () => {
  const root = repo({ "compose.yml": `demo:1.0.0@sha256:${D1}\n`, Dockerfile: "ARG DEMO_VERSION=0.9.0\n" });
  assert.throws(() => readPins(tool, root), /Dockerfile says version 0\.9\.0 where another site says 1\.0\.0/);
});

test("a pattern that matches nothing is refused: the manifest no longer describes the file", () => {
  const root = repo({ "compose.yml": `demo:1.0.0@sha256:${D1}\n`, Dockerfile: "ARG RENAMED_VERSION=1.0.0\n" });
  assert.throws(() => readPins(tool, root), /matches nothing in Dockerfile/);
});

test("a pattern's groups are the ones it names, in order", () => {
  assert.deepEqual(groupNames("telegram-mcp:(?<version>\\d+)-(?<commit7>[0-9a-f]{7})(?:x)?"), ["version", "commit7"]);
});
