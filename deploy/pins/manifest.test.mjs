// The manifest against the repository it describes: every pattern still matches its file and the places that pin one tool agree, and nothing the repository pins is missing from it.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadManifest, problemsOf, toolsOf } from "./manifest.mjs";
import { REPO_ROOT } from "./bump.mjs";
import { readPins } from "./sites.mjs";

const manifest = loadManifest(join(REPO_ROOT, "deploy/pins/manifest.json"));
const scopes = JSON.parse(readFileSync(join(REPO_ROOT, ".github/workflow.json"), "utf8")).commits.scopes;
const tools = toolsOf(manifest);
const pinsOf = new Map(tools.map((t) => [t.id, readPins(t, REPO_ROOT)]));

test("the manifest is well formed: valid scopes and card, a source and a version or digest site for each tool, no id that another's branches would match", () => {
  assert.deepEqual(problemsOf(manifest, scopes), []);
});

test("every site matches its file and every tool's places agree on its pin", () => {
  for (const tool of tools) {
    const { values } = pinsOf.get(tool.id);
    if (tool.source.kind === "floating-tag") assert.match(values.digest, /^[0-9a-f]{64}$/, tool.id);
    else assert.match(values.version, /^\d+(\.\d+)+$/, tool.id);
    for (const name of Object.keys(tool.hashes ?? {})) assert.ok(values[name], `${tool.id} records ${name}`);
  }
});

const SKIPPED_DIRS = new Set(["node_modules", "build"]);
function filesUnder(dir) {
  return readdirSync(join(REPO_ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && !e.parentPath.split("/").some((p) => SKIPPED_DIRS.has(p)))
    .map((e) => join(e.parentPath, e.name).slice(REPO_ROOT.length + 1));
}

// Code and config that carry a pin; tests, fixtures and docs name digests as examples, and the devbox's own Hindsight file is held at the version its one-time merge script is written against.
const NOT_MANAGED = new Set(["src/services/memory-gate/docker-compose.yml"]);
const isPinFile = (f) => /(^|\/)(Dockerfile|docker-compose\.yml|compose\.yml|ci\.yml)$|\.mjs$/.test(f) && !/\.test\.mjs$/.test(f) && !NOT_MANAGED.has(f);

test("every image digest the code and the compose files pin is a pin of the manifest, so a new pin cannot be added without a bump for it", () => {
  const recorded = new Set([...pinsOf.values()].flatMap((p) => p.found.filter((f) => f.name === "digest").map((f) => f.value)));
  const missing = [];
  for (const file of [...filesUnder("deploy"), ...["src", "guard", "connect", "runner", "tools", "sidecars"].flatMap(filesUnder), ".github/workflows/ci.yml"].filter(isPinFile)) {
    for (const m of readFileSync(join(REPO_ROOT, file), "utf8").matchAll(/sha256:([0-9a-f]{64})/g)) if (!recorded.has(m[1])) missing.push(`${file}: ${m[1].slice(0, 12)}`);
  }
  assert.deepEqual(missing, [], "a digest pinned in a file that no tool of deploy/pins/manifest.json records");
});

test("every ARG with a default in the Dockerfiles that pin tools is a pin of the manifest", () => {
  const sites = tools.flatMap((t) => t.sites).filter((s) => s.file.endsWith("Dockerfile"));
  const missing = [];
  for (const file of ["deploy/install/Dockerfile", "deploy/browser-container/Dockerfile", "deploy/desktop-container/Dockerfile", "deploy/sandbox/Dockerfile", "deploy/runner/Dockerfile"]) {
    const text = readFileSync(join(REPO_ROOT, file), "utf8");
    const covered = new Set();
    for (const s of sites.filter((x) => x.file === file)) for (const m of text.matchAll(new RegExp(s.pattern, "gm"))) covered.add(text.slice(0, m.index).split("\n").length);
    text.split("\n").forEach((line, i) => {
      if (/^ARG [A-Z0-9_]+=\S/.test(line) && !covered.has(i + 1)) missing.push(`${file}:${i + 1}: ${line.slice(0, 60)}`);
    });
  }
  assert.deepEqual(missing, []);
});
