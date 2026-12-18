// Two contracts this file exists to defend:
//
//   - The reservation plan `--internal-reserve` computes under `DISPATCH_DRY_RUN=1` is exactly
//     what the pre-move corpus `dispatch.mjs` computed for the same input (proven once, by
//     hand, in the PR body; this pins it so a later change cannot regress it silently).
//   - A tenant with `features.dispatch` off cannot reserve a real run: `dispatchIssue`/
//     `dispatchTask` refuse before touching anything substrate-specific, naming the tenant, not a
//     raw CLI error or a stack trace.
//
// Both run the real CLI entrypoint as a subprocess (exactly how `runLocked` invokes it in
// production), so the assertions hold for the actual process boundary these tools cross, not
// just for an in-process function call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildTenant, tenantFiles } from "../../install/scaffold.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DISPATCH_MJS = join(HERE, "dispatch.mjs");
const RUNS_DIR = join(process.env.HOME, ".local/state/agent-pickup/runs");

/** Copies the acme tenant fixture (no coding agents: `features.dispatch` is off) into a fresh temp dir, ready for `VERA_TENANT_DIR`. */
function tenantDirWithoutDispatch() {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-test-tenant-"));
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(join(HERE, "..", "..", "tenant", "tenant.acme.fixture.yaml"), "utf8"), "utf8");
  return dir;
}

/** Deletes a run's state file if the test left one behind (dry-run records are otherwise
 * harmless, but a leftover would confuse a later real dispatch reading the same directory). */
function forgetRun(identifier) {
  const p = join(RUNS_DIR, `${identifier.toLowerCase()}.json`);
  if (existsSync(p)) rmSync(p);
}

function internalReserve(payload, envOverrides = {}) {
  return execFileSync(process.execPath, [DISPATCH_MJS, "--internal-reserve", JSON.stringify(payload)], {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
}

test("DISPATCH_MODULE resolves inside src/services/dispatch (sibling of server.mjs)", () => {
  assert.ok(existsSync(DISPATCH_MJS));
  assert.equal(dirname(DISPATCH_MJS), HERE);
});

test("dry-run reservation plan for an issue matches the pre-move corpus dispatch.mjs (ENG-393 PR body)", () => {
  const identifier = "LOR393-TEST-DRYRUN-ISSUE";
  forgetRun(identifier);
  try {
    const out = internalReserve(
      { identifier, reason: "dry run parity check", max: 2, workspace: null, kind: "issue" },
      { DISPATCH_DRY_RUN: "1", DISPATCH_RUN_ID: "fixed-test-run-id" },
    );
    assert.deepEqual(JSON.parse(out.trim()), {
      identifier,
      branch: "lor393-test-dryrun-issue",
      worktree: `${process.env.HOME}/.local/state/agent-pickup/worktrees/dry-run/lor393-test-dryrun-issue`,
      runId: "fixed-test-run-id",
      dryRun: true,
    });
  } finally {
    forgetRun(identifier);
  }
});

test("dry-run reservation plan for an ad-hoc task matches the pre-move corpus dispatch.mjs (ENG-393 PR body)", () => {
  const identifier = "task-lor393-test-dryrun";
  forgetRun(identifier);
  try {
    const out = internalReserve(
      { identifier, reason: "dry run parity check task", max: 2, kind: "task", repo: "vera", task: "prove dry-run parity" },
      { DISPATCH_DRY_RUN: "1", DISPATCH_RUN_ID: "fixed-test-run-id-2" },
    );
    assert.deepEqual(JSON.parse(out.trim()), {
      identifier,
      branch: "task-lor393-test-dryrun",
      worktree: `${process.env.HOME}/.local/state/agent-pickup/worktrees/dry-run/task-lor393-test-dryrun`,
      runId: "fixed-test-run-id-2",
      dryRun: true,
    });
  } finally {
    forgetRun(identifier);
  }
});

test("a tenant with features.dispatch off cannot reserve a real run: refused with the tenant's name, not a raw CLI error", () => {
  const tenantDir = tenantDirWithoutDispatch();
  const identifier = "LOR393-TEST-NONE";
  forgetRun(identifier);
  try {
    assert.throws(
      () => internalReserve(
        { identifier, reason: "dispatch off check", max: 2, kind: "issue" },
        { VERA_TENANT_DIR: tenantDir },
      ),
      (err) => {
        const stderr = String(err.stderr || "");
        assert.match(stderr, /acme/, "message does not name the tenant");
        assert.match(stderr, /features\.dispatch is off/);
        // Not a stack trace: a single readable line, the shape `server.mjs`'s callTool
        // catches and returns as `{ isError: true, text: e.message }`.
        assert.equal(stderr.trim().split("\n").length, 1, "expected one readable line, not a stack trace");
        return true;
      },
    );
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    forgetRun(identifier);
  }
});

// The compose install's tenant has `features.dispatch` on, whose worker runner starts the agent in a container of the worker image: a reservation on it must get past this check.
test("a tenant with features.dispatch on is not refused for it: the compose install's agents run through it", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-test-container-"));
  const tenant = buildTenant({ domain: "vera.example.test", adminEmail: "admin@vera.example.test", features: "standard" });
  assert.equal(tenant.features.dispatch, true);
  for (const [rel, text] of Object.entries(tenantFiles(tenant))) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const tenantDir = dir;
  const identifier = "LOR393-TEST-CONTAINER";
  forgetRun(identifier);
  try {
    let stderr = "";
    try {
      internalReserve({ identifier, reason: "dispatch on check", max: 2, kind: "issue" }, { VERA_TENANT_DIR: tenantDir });
    } catch (err) {
      stderr = String(err.stderr || "");
    }
    assert.doesNotMatch(stderr, /cannot start an agent/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    forgetRun(identifier);
  }
});

test("a tenant with features.dispatch off still reserves nothing under DISPATCH_DRY_RUN=1 the same way a tenant with it on does (dry run is exempt from the check)", () => {
  const tenantDir = tenantDirWithoutDispatch();
  const identifier = "LOR393-TEST-NONE-DRYRUN";
  forgetRun(identifier);
  try {
    const out = internalReserve(
      { identifier, reason: "dry run with dispatch off", max: 2, kind: "issue" },
      { VERA_TENANT_DIR: tenantDir, DISPATCH_DRY_RUN: "1", DISPATCH_RUN_ID: "fixed-test-run-id-3" },
    );
    assert.equal(JSON.parse(out.trim()).dryRun, true);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    forgetRun(identifier);
  }
});

test("a new assignment is refused with one sentence naming the owner's own tools, and an existing run is still listed", async () => {
  const saved = process.env.VERA_CODING_RUNS;
  delete process.env.VERA_CODING_RUNS;
  const identifier = "LOR1261-TEST-LISTED";
  try {
    const d = await import(`./dispatch.mjs?refusal=${Date.now()}`);
    mkdirSync(RUNS_DIR, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(RUNS_DIR, `${identifier.toLowerCase()}.json`), JSON.stringify({
      identifier, state: "running", kind: "task", task: "x", worktree: "/nowhere", startedAt: now, updatedAt: now,
    }));
    assert.throws(() => d.dispatchIssue({ identifier: "LOR1261-NEW" }), (e) => e.message === d.NO_NEW_RUNS && /your own coding tools/.test(e.message));
    assert.throws(() => d.dispatchTask({ repo: "x", task: "y" }), /no longer runs coding work/);
    assert.throws(() => d.dispatchResearch({ question: "q" }), /no longer runs coding work/);
    assert.ok(d.listRuns().some((r) => r.identifier === identifier));
  } finally {
    if (saved !== undefined) process.env.VERA_CODING_RUNS = saved;
    forgetRun(identifier);
  }
});
