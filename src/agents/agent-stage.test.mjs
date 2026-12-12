import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteUrlsOf, stageOmpContainerDir } from "./agent-stage.mjs";
import { OMP_DEFAULT_SETTINGS, ompConfigOf } from "./omp-config.mjs";
import { removeStaged } from "./worker-skills.mjs";
import { parse as parseYaml } from "yaml";

test("a run's remotes are read from its repository's configuration file, with nothing the file names run", () => {
  assert.deepEqual(remoteUrlsOf("/x", () => "remote.origin.url /srv/r.git\nremote.up.pushurl DISABLED\n"), ["/srv/r.git", "DISABLED"]);
  assert.deepEqual(remoteUrlsOf("/x", () => { throw new Error("exit 1"); }), []);
});

test("a run's configuration is written as the config.yml of its own directory, read-only and the run's alone, and staged again it is made afresh", () => {
  const root = mkdtempSync(join(tmpdir(), "stage-omp-config-"));
  try {
    const config = ompConfigOf(OMP_DEFAULT_SETTINGS, { memory: { url: "http://127.0.0.1:8333", token: "run-token-1", bank: "homebase-u-alice" } });
    const staged = stageOmpContainerDir({ stageDir: root, identifier: "LOR-2", config });
    assert.equal(staged.dir, join(root, "dispatch-lor-2.omp-agent"));
    assert.deepEqual(parseYaml(readFileSync(staged.config, "utf8")), config);
    assert.equal(statSync(staged.config).mode & 0o222, 0, "the container cannot rewrite it");
    assert.equal(statSync(staged.dir).mode & 0o222, 0);
    assert.equal(staged.models, null);
    assert.equal(staged.mcp, null);
    const again = stageOmpContainerDir({ stageDir: root, identifier: "LOR-2", config: { ...config, defaultThinkingLevel: "low" } });
    assert.equal(again.dir, staged.dir);
    assert.equal(parseYaml(readFileSync(again.config, "utf8")).defaultThinkingLevel, "low");
  } finally { removeStaged(root); }
});

test("a run with a models file and MCP servers but no configuration is staged both and no config.yml; one with none of the three has no directory", () => {
  const root = mkdtempSync(join(tmpdir(), "stage-omp-pool-"));
  try {
    const staged = stageOmpContainerDir({ stageDir: root, identifier: "LOR-3", config: {}, models: "providers: {}\n", mcp: "{\"mcpServers\":{}}" });
    assert.equal(staged.config, null);
    assert.equal(readFileSync(staged.models, "utf8"), "providers: {}\n");
    assert.equal(readFileSync(staged.mcp, "utf8"), "{\"mcpServers\":{}}");
    assert.equal(lstatSync(staged.dir).isDirectory(), true);
    assert.throws(() => stageOmpContainerDir({ stageDir: root, identifier: "LOR-4", config: {} }), /no use for an omp directory/);
  } finally { removeStaged(root); }
});
