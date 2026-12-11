// LOR-1161: `mcp/warm-npx.mjs` fetches a package into the directory `npx -y <spec>` starts it from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warm, warmArgs } from "./mcp/warm-npx.mjs";

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "warm-npx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("one npm call per set, in order, each naming every spec of the set as a package", (t) => {
  const dir = scratch(t);
  const file = join(dir, "sets.json");
  writeFileSync(file, JSON.stringify([["a@1.0.0"], ["b@2.0.0", "c@3.0.0"]]));
  const calls = [];
  assert.equal(warm(file, { run: (command, args) => (calls.push([command, args]), { status: 0 }) }), 2);
  assert.deepEqual(calls, [
    ["npm", ["exec", "--yes", "--package=a@1.0.0", "--", "node", "-e", "0"]],
    ["npm", ["exec", "--yes", "--package=b@2.0.0", "--package=c@3.0.0", "--", "node", "-e", "0"]],
  ]);
  assert.deepEqual(warmArgs([]).slice(0, 2), ["exec", "--yes"]);
});

test("a package that cannot be fetched stops the build and names it", (t) => {
  const dir = scratch(t);
  const file = join(dir, "sets.json");
  writeFileSync(file, JSON.stringify([["a@1.0.0"], ["b@2.0.0"]]));
  const seen = [];
  assert.throws(() => warm(file, { run: (_c, args) => (seen.push(args), { status: seen.length === 1 ? 1 : 0 }) }), /fetching a@1\.0\.0 for the head's image failed \(npm exit 1\)/);
  assert.equal(seen.length, 1, "the next set is not tried");
  writeFileSync(file, "[]");
  assert.equal(warm(file, { run: () => assert.fail("nothing to fetch") }), 0);
});

test("what it fetches is the directory `npx -y --package=<spec>` starts from: a second start finds it and adds none (real npm, no network)", (t) => {
  const dir = scratch(t);
  const pkg = join(dir, "pkg");
  mkdirSync(pkg);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "warm-probe", version: "1.0.0", bin: { "warm-probe": "bin.js" } }));
  writeFileSync(join(pkg, "bin.js"), "#!/usr/bin/env node\nconsole.log('started');\n");
  const packed = spawnSync("npm", ["pack", "--pack-destination", dir, pkg], { encoding: "utf8", env: { ...process.env, npm_config_cache: join(dir, "pack-cache") } });
  assert.equal(packed.status, 0, packed.stderr);
  const tarball = join(dir, packed.stdout.trim().split("\n").pop());
  const cache = join(dir, "cache");
  const env = { ...process.env, npm_config_cache: cache, npm_config_offline: "true", npm_config_update_notifier: "false" };
  const sets = join(dir, "sets.json");
  writeFileSync(sets, JSON.stringify([[tarball]]));
  const before = spawnSync(process.execPath, [new URL("./mcp/warm-npx.mjs", import.meta.url).pathname, sets], { encoding: "utf8", env });
  assert.equal(before.status, 0, before.stderr);
  const warmed = readdirSync(join(cache, "_npx"));
  assert.equal(warmed.length, 1);
  const started = spawnSync("npx", ["-y", `--package=${tarball}`, "warm-probe"], { encoding: "utf8", env });
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stdout, /started/);
  assert.deepEqual(readdirSync(join(cache, "_npx")), warmed, "npx used the directory that was fetched and made no other");
});
