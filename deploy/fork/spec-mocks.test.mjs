// LOR-717: no spec of the fork mocks a module with `{ virtual: true }`.
//
// Jest keeps one resolver per worker, shared by every spec file that worker runs, and that resolver
// caches a module's mock id by (requiring file, module name). A virtual mock's id is the bare name;
// the id of the same module mocked any other way, or not at all, is its resolved path. Whichever
// spec of a worker first asks for a source file's `require('@librechat/data-schemas')` fixes the
// id every later spec of that worker gets for that file, so a virtual mock of a module that exists
// is applied or silently missed depending on which specs shared the worker and in what order. That
// is why the trunk suite failed in different files on every push to main (AuthService's CloudFront
// cases, `optionalShareFileAuth`, `tenantMcp` before them) and passed alone: a mock that never fires.
// Reproduced in isolation: a spec that loads the real `optionalShareFileAuth.js`, then
// `optionalShareFileAuth.spec.js`, in one worker, fails its `runAsSystem` assertions; the other order
// passes.
//
// A module that exists is mocked with `jest.mock(name, factory)`, which needs it to resolve (the
// workspace packages are built before any spec runs, in the gate and in CI). A module that does not
// exist has no business in a spec of code that requires it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FORK_PREFIX } from "./base-tag.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SPEC_RE = /(?:\.(?:spec|test)\.[cm]?[jt]sx?$|\/__tests__\/[^/]+\.[cm]?[jt]sx?$)/;
const VIRTUAL_RE = /\bvirtual\s*:\s*true\b/;

/** The 1-based lines of `source` that turn a mock virtual. Pure, so it is tested. */
export function virtualMockLines(source) {
  return source.split("\n").flatMap((line, i) => (VIRTUAL_RE.test(line) ? [i + 1] : []));
}

test("virtualMockLines finds the option in every spelling the fork has used", () => {
  assert.deepEqual(virtualMockLines("jest.mock('sharp', () => jest.fn(), { virtual: true });"), [1]);
  assert.deepEqual(virtualMockLines("jest.mock(\n  'x',\n  () => ({}),\n  { virtual: true },\n);"), [4]);
  assert.deepEqual(virtualMockLines("jest.doMock('x', f, {virtual:true})\nok\njest.mock('y', f, { virtual : true })"), [1, 3]);
  assert.deepEqual(virtualMockLines("jest.mock('x', () => ({ virtual: false }));\nconst virtualMachine = true;"), []);
});

test("no spec under apps/librechat mocks a module virtually", () => {
  const tracked = execFileSync("git", ["-C", REPO_ROOT, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", FORK_PREFIX], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter((f) => SPEC_RE.test(f) && !f.startsWith(`${FORK_PREFIX}/e2e/`));
  assert.ok(tracked.length > 500, `only ${tracked.length} specs found: is ${FORK_PREFIX} checked out?`);
  const offenders = tracked.flatMap((file) => virtualMockLines(readFileSync(join(REPO_ROOT, file), "utf8")).map((line) => `${file}:${line}`));
  assert.deepEqual(offenders, [], "mock the module without { virtual: true } (see the header of deploy/fork/spec-mocks.test.mjs)");
});
