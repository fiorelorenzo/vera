// `veractl coding-data`: lists what the coding work of earlier releases left on disk, exports the run records first, and deletes only after a confirmation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodingDataCommand } from "./coding-data-cli.mjs";
import { codingDataNotice, exportName, human } from "./coding-data.mjs";
import { layoutFor } from "./install.mjs";

/** An installation as `veractl install` leaves it, with what the coding work left behind: run records and a worktree, a clone, the sealed GitHub App records. */
function installation({ leftovers = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "coding-data-"));
  const L = layoutFor(root, "vera");
  const product = join(root, "product");
  mkdirSync(join(product, "deploy/compose"), { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  mongodb:\n    image: mongo:8.0.20\nvolumes:\n  librechat-data:\n");
  for (const dir of [L.state, join(L.state, "data"), join(L.state, "push"), L.tenantDir, L.credentialDir, join(L.svcHome, ".local/state")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(L.tenantDir, "tenant.yaml"), "id: vera\n");
  writeFileSync(join(L.state, "compose.env"), [
    `VERA_STATE=${L.state}`, `VERA_REPO=${product}`, `VERA_DATA=${join(L.state, "data")}`, `VERA_PUSH_STATE=${join(L.state, "push")}`,
    `VERA_SKILLS=${join(L.state, "skills-none")}`, `VERA_ARTIFACTS=${join(L.state, "artifacts-none")}`,
    `VERA_HOME=${L.home}`, `VERA_SVC_HOME=${L.svcHome}`, `VERA_CONFIG_HOME=${L.configHome}`, `VERA_TENANT_ID=vera`,
    `VERA_TENANT_DIR=${L.tenantDir}`, `VERA_CLIENTS_DIR=${L.clientsDir}`, "VERA_SERVICES_IMAGE=services:test",
  ].join("\n") + "\n");
  const paths = {
    runs: join(L.svcHome, ".local/state/agent-pickup"),
    clones: join(L.svcHome, "projects"),
    github: join(L.state, "settings/github"),
  };
  if (leftovers) {
    mkdirSync(join(paths.runs, "runs"), { recursive: true });
    mkdirSync(join(paths.runs, "worktrees/repo-a"), { recursive: true });
    writeFileSync(join(paths.runs, "runs/eng-1.json"), JSON.stringify({ identifier: "eng-1", state: "done" }));
    writeFileSync(join(paths.runs, "runs/eng-1.events.jsonl"), "{\"type\":\"start\"}\n".repeat(50));
    writeFileSync(join(paths.runs, "worktrees/repo-a/file.txt"), "a checkout");
    mkdirSync(join(paths.clones, "some-repo/.git"), { recursive: true });
    writeFileSync(join(paths.clones, "some-repo/README.md"), "x".repeat(2048));
    mkdirSync(paths.github, { recursive: true });
    writeFileSync(join(paths.github, "app.json"), "{\"sealed\":true}");
    // Something that is not coding work and must survive.
    writeFileSync(join(L.state, "settings/audit.log"), "keep me");
  }
  return { root, L, paths };
}

const io = (answers = null) => {
  const out = [];
  const err = [];
  const asked = [];
  const ask = answers === null ? null : async (question) => { asked.push(question); return answers.shift() ?? ""; };
  return { out, err, asked, deps: { log: (l) => out.push(l), error: (l) => err.push(l), ask } };
};

const NOW = () => new Date("2026-12-18T10:20:30Z");
const exists = (p) => existsSync(p);

test("list shows the three places with their sizes and changes nothing", async () => {
  const fx = installation();
  const t = io();
  const code = await runCodingDataCommand(["--root", fx.root], { ...t.deps, env: {} });
  assert.equal(code, 0);
  const text = t.out.join("\n");
  for (const path of Object.values(fx.paths)) assert.ok(text.includes(path), `${path} is listed`);
  assert.match(text, /run records, transcripts and worktrees/);
  assert.match(text, /\b2\.0 KiB\b.*repository clones/, "the clone's size is shown");
  assert.match(text, /total/);
  for (const path of Object.values(fx.paths)) assert.ok(exists(path), `${path} is still there`);
  assert.deepEqual(readdirSync(join(fx.L.home)).includes("backups"), false, "no export was written");
});

test("an installation with none of it says so and removes nothing", async () => {
  const fx = installation({ leftovers: false });
  const t = io();
  assert.equal(await runCodingDataCommand(["remove", "--root", fx.root, "--yes"], { ...t.deps, env: {} }), 0);
  assert.match(t.out.join("\n"), /nothing of the coding work .* is left/);
});

test("remove with nobody to confirm and no --yes refuses before it writes or deletes anything", async () => {
  const fx = installation();
  const t = io(null);
  const code = await runCodingDataCommand(["remove", "--root", fx.root], { ...t.deps, env: {} });
  assert.equal(code, 2);
  assert.match(t.err.join("\n"), /nobody is here to confirm.*--yes/s);
  for (const path of Object.values(fx.paths)) assert.ok(exists(path));
  assert.equal(exists(join(fx.L.home, "backups")), false, "and no export was started");
});

test("--yes writes the run records to the default place first, then deletes the three places and leaves the rest of the state", async () => {
  const fx = installation();
  const t = io(null);
  const code = await runCodingDataCommand(["remove", "--root", fx.root, "--yes"], { ...t.deps, env: {}, now: NOW });
  assert.equal(code, 0, t.err.join("\n"));
  const archive = join(fx.L.home, "backups", exportName("vera", NOW()));
  assert.match(archive, /coding-runs-vera-20261218T102030Z\.tar\.gz$/);
  assert.ok(exists(archive), "the export is written beside the backups");
  assert.equal(statSync(archive).mode & 0o777, 0o600, "private: transcripts hold what was said to an agent");
  const listing = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
  assert.match(listing, /agent-pickup\/runs\/eng-1\.json/);
  assert.match(listing, /agent-pickup\/runs\/eng-1\.events\.jsonl/);
  assert.doesNotMatch(listing, /worktrees/, "a worktree is a checkout of a repository that exists elsewhere");
  assert.deepEqual(readdirSync(join(fx.L.home, "backups")), [exportName("vera", NOW())], "no .part file is left");
  for (const path of Object.values(fx.paths)) assert.equal(exists(path), false, `${path} is gone`);
  assert.equal(readFileSync(join(fx.L.state, "settings/audit.log"), "utf8"), "keep me", "the rest of the Settings state stays");
  assert.ok(exists(join(fx.L.svcHome, ".local/state")), "and the state folder");
  const out = t.out.join("\n");
  assert.ok(out.indexOf("export written") < out.indexOf("deleted "), "the export is said before the first deletion");
});

test("--no-export deletes without an archive, and --export names where it goes", async () => {
  const none = installation();
  const t1 = io(null);
  assert.equal(await runCodingDataCommand(["remove", "--root", none.root, "--yes", "--no-export"], { ...t1.deps, env: {} }), 0);
  assert.equal(exists(join(none.L.home, "backups")), false);
  assert.equal(exists(none.paths.runs), false);

  const named = installation();
  const target = join(mkdtempSync(join(tmpdir(), "coding-data-out-")), "history.tar.gz");
  const t2 = io(null);
  assert.equal(await runCodingDataCommand(["remove", "--root", named.root, "--yes", "--export", target], { ...t2.deps, env: {} }), 0, t2.err.join("\n"));
  assert.match(execFileSync("tar", ["-tzf", target], { encoding: "utf8" }), /agent-pickup\/runs\/eng-1\.json/);
  assert.equal(exists(named.paths.runs), false);
});

test("an export that cannot be written deletes nothing", async () => {
  const fx = installation();
  const target = join(mkdtempSync(join(tmpdir(), "coding-data-out-")), "history.tar.gz");
  writeFileSync(target, "someone else's file");
  const t = io(null);
  const code = await runCodingDataCommand(["remove", "--root", fx.root, "--yes", "--export", target], { ...t.deps, env: {} });
  assert.equal(code, 1);
  assert.match(t.err.join("\n"), /export failed.*exists.*nothing was deleted/s);
  assert.equal(readFileSync(target, "utf8"), "someone else's file", "an existing file is never replaced");
  for (const path of Object.values(fx.paths)) assert.ok(exists(path));
});

test("an export inside what is about to be deleted, or not a tar.gz, is refused up front", async () => {
  const fx = installation();
  for (const bad of [join(fx.paths.runs, "inside.tar.gz"), join(fx.L.home, "backups", "history.zip")]) {
    const t = io(null);
    assert.equal(await runCodingDataCommand(["remove", "--root", fx.root, "--yes", "--export", bad], { ...t.deps, env: {} }), 2, bad);
  }
  for (const path of Object.values(fx.paths)) assert.ok(exists(path));
});

test("on a terminal it asks about the export, then for the word delete; anything else deletes nothing", async () => {
  const declined = installation();
  const t1 = io(["y", "", "no"]);
  assert.equal(await runCodingDataCommand(["remove", "--root", declined.root], { ...t1.deps, env: {}, now: NOW }), 1);
  assert.match(t1.out.join("\n"), /nothing was deleted/);
  for (const path of Object.values(declined.paths)) assert.ok(exists(path));
  assert.ok(exists(join(declined.L.home, "backups", exportName("vera", NOW()))), "the export asked for was written before the question about deleting");

  const confirmed = installation();
  const t2 = io(["", "", "delete"]);
  assert.equal(await runCodingDataCommand(["remove", "--root", confirmed.root], { ...t2.deps, env: {}, now: NOW }), 0, t2.err.join("\n"));
  assert.deepEqual(t2.asked.map((q) => q.split(" ")[0]), ["Write", "Where?", "Type"]);
  assert.ok(exists(join(confirmed.L.home, "backups", exportName("vera", NOW()))));
  for (const path of Object.values(confirmed.paths)) assert.equal(exists(path), false);

  const skipped = installation();
  const t3 = io(["n", "delete"]);
  assert.equal(await runCodingDataCommand(["remove", "--root", skipped.root], { ...t3.deps, env: {} }), 0);
  assert.equal(exists(join(skipped.L.home, "backups")), false, "a person who declines the export gets none");
  assert.equal(exists(skipped.paths.runs), false);
  assert.match(t3.out.join("\n"), /no export was written/);
});

test("the notice an update says names the command and only appears while something is left", () => {
  const fx = installation();
  assert.match(codingDataNotice({ svcHome: fx.L.svcHome, stateDir: fx.L.state }), /coding-data.*coding-data remove.*Nothing removes it by itself/s);
  const clean = installation({ leftovers: false });
  assert.equal(codingDataNotice({ svcHome: clean.L.svcHome, stateDir: clean.L.state }), null);
});

test("sizes are printed in the unit a person reads", () => {
  assert.equal(human(812), "812 B");
  assert.equal(human(1536), "1.5 KiB");
  assert.equal(human(5 * 1024 * 1024 * 1024), "5.0 GiB");
});
