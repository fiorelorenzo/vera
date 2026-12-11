// The head's container mounts only this directory (`/app/browser-guard`), never `packages/core` or a node_modules
// that has `@assistant/*`. #183 imported a workspace package into the shim and every browser mount died at start with
// ERR_MODULE_NOT_FOUND. This copies the directory alone into a temp dir and runs what the container runs from it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BROWSER_GATE_KEY_HEADER } from "@assistant/core/browser-gate-key.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

function mount(t) {
  const root = mkdtempSync(join(tmpdir(), "browser-guard-mount-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "browser-guard");
  cpSync(HERE, dir, { recursive: true, filter: (src) => !src.includes("node_modules") });
  return dir;
}

test("the shim starts from a copy of packages/browser-guard alone", (t) => {
  const dir = mount(t);
  const r = spawnSync(process.execPath, [join(dir, "mcp-shim.mjs"), "--secret-tools", "--page-frames", "--", process.execPath, "-e", "0"], { encoding: "utf8", timeout: 20_000, input: "", env: { ...process.env, BROWSER_INITIATOR: "person" } });
  assert.doesNotMatch(r.stderr, /ERR_MODULE_NOT_FOUND|Cannot find (package|module)/, r.stderr);
});

test("the head's hook loads from a copy of packages/browser-guard alone", (t) => {
  const dir = mount(t);
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(dir, "chat-approval-hook.mjs"))}); if (typeof m.default !== "function") throw new Error("no default export");`], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
});

test("the header the shim sends is the one the service reads", async () => {
  const { readFileSync } = await import("node:fs");
  assert.match(readFileSync(join(HERE, "mcp-shim.mjs"), "utf8"), new RegExp(`"${BROWSER_GATE_KEY_HEADER}"`));
});
