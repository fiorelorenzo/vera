// The title and body of a bump against the repository's own PR linter (`.github/kit/bin/pr_lint.py`, which CI's `kit` job runs on the real pull request), for every tool of the manifest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "./bump.mjs";
import { loadManifest, toolsOf } from "./manifest.mjs";
import { branchName, isBranchOf, prBody, prTitle } from "./pr-text.mjs";
import { readPins } from "./sites.mjs";

const manifest = loadManifest(join(REPO_ROOT, "deploy/pins/manifest.json"));

function lint(title, body) {
  const file = join(mkdtempSync(join(tmpdir(), "pin-text-")), "body.md");
  writeFileSync(file, body);
  const r = spawnSync("python3", [join(REPO_ROOT, ".github/kit/bin/pr_lint.py"), "--repo", REPO_ROOT, "--title", title, "--body-file", file], { encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

/** What a bump of the tool would say, with the longest plausible new version or a fresh digest. */
function sample(tool) {
  const current = readPins(tool, REPO_ROOT);
  const floating = tool.source.kind === "floating-tag";
  const label = floating ? `sha256:${"9".repeat(12)}` : "2026.12.31.1234";
  const values = floating ? { digest: "9".repeat(64) } : { version: label, ...Object.fromEntries(Object.keys(tool.hashes ?? {}).map((k) => [k, "9".repeat(64)])) };
  const changed = new Map([[tool.sites[0].file, Object.entries(values).map(([name, to]) => ({ name, from: current.values[name] ?? "", to }))]]);
  return { current, latest: { version: floating ? null : label, label, values, evidence: ["digest: read from the registry"] }, changed };
}

test("the pull request of every tool of the manifest passes the repository's own PR lint", () => {
  for (const tool of toolsOf(manifest)) {
    const { current, latest, changed } = sample(tool);
    const title = prTitle(tool, latest.label);
    const body = prBody({ tool, current, latest, changed, leftovers: ["docs/x.md:3:says the old version"], card: "LOR-1128" });
    const r = lint(title, body);
    assert.equal(r.status, 0, `${tool.id}: ${title}\n${r.out}`);
  }
});

test("a body with nothing to look at twice, nothing left behind and no changelog link still passes", () => {
  const tool = { id: "bare", scope: "deploy", source: { kind: "floating-tag" }, sites: [] };
  const body = prBody({ tool, current: { values: { digest: "1".repeat(64) } }, latest: { version: null, label: `sha256:${"2".repeat(12)}`, values: { digest: "2".repeat(64) }, evidence: ["digest: x"] }, changed: new Map([["f", [{ name: "digest", from: "1".repeat(64), to: "2".repeat(64) }]]]), leftovers: [], card: "LOR-1" });
  assert.equal(lint(prTitle(tool, `sha256:${"2".repeat(12)}`), body).status, 0);
  assert.doesNotMatch(body, /changes: /);
  assert.match(body, /Nothing beyond the release notes/);
});

test("the pull request names the card it is given, as the last line", () => {
  const tool = toolsOf(manifest)[0];
  const { current, latest, changed } = sample(tool);
  assert.ok(prBody({ tool, current, latest, changed, leftovers: [], card: "LOR-77" }).endsWith("\nLinear: LOR-77.\n"));
});

test("a branch is bump/<tool>-<version> and only its own tool's branches are its", () => {
  const [a, b] = [{ id: "chrome-for-testing" }, { id: "chrome-devtools-mcp" }];
  assert.equal(branchName(a, "158.0.8127.107"), "bump/chrome-for-testing-158.0.8127.107");
  assert.equal(branchName({ id: "node" }, "sha256:83079001d4ca"), "bump/node-sha256-83079001d4ca");
  assert.ok(isBranchOf(a, "bump/chrome-for-testing-158.0.8127.107"));
  assert.ok(!isBranchOf(a, "bump/chrome-devtools-mcp-1.15.0"));
  assert.ok(isBranchOf(b, "bump/chrome-devtools-mcp-1.15.0"));
});
