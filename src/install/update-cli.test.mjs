import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutFor } from "./install.mjs";
import { createServer } from "node:http";
import { UPDATE_USAGE, UsageError, parseUpdateArgs, runStart, runVersion, withDefaultTimeout } from "./update-cli.mjs";
import { readJson, updatePaths } from "./update/state.mjs";
import { digest, fakeRegistry, releaseOf } from "./update/registry-fixture.mjs";

/** An installation on disk that runs release `running` (or none), with a registry that publishes `published`. */
async function installation({ running = "1.0.0", published = ["1.0.0", "1.1.0"], pending, previous } = {}) {
  const root = mkdtempSync(join(tmpdir(), "update-cli-"));
  const L = { ...layoutFor(root, "t"), tenantId: "t" };
  const registry = await fakeRegistry({ releases: published.map((v, i) => (typeof v === "string" ? releaseOf(v, String(i + 1)) : v)) });
  for (const dir of [L.state, L.configHome, L.tenantDir, L.credentialDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(L.tenantDir, "tenant.yaml"), "id: t\n");
  writeFileSync(join(L.state, "compose.env"), "VERA_STATE=x\n");
  writeFileSync(L.installEnv, `VERA_REGISTRY=127.0.0.1:${registry.port}/own\nVERA_SERVICES_IMAGE=r/vera-services@${digest("1")}\n`);
  const p = updatePaths(L.state);
  mkdirSync(p.dir, { recursive: true });
  if (running) writeFileSync(p.release, JSON.stringify({ version: running, images: { head: `r/librechat@${digest("1")}`, services: `r/vera-services@${digest("1")}`, worker: `r/vera-worker@${digest("1")}` }, overlay: "o", installedAt: "2026-01-01T00:00:00Z", ...(pending ? { pending } : {}) }));
  if (previous) {
    mkdirSync(p.previousDir, { recursive: true });
    writeFileSync(p.previousRelease, JSON.stringify(previous));
  }
  const calls = [];
  const logs = [];
  const io = {
    log: (l) => logs.push(l),
    exec: async (cmd, args, o) => {
      calls.push({ line: `${cmd} ${args.join(" ")}`, env: o?.env, input: o?.input });
      if (args[0] === "image" && args[1] === "inspect") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { root, L, registry, calls, logs, io, p, env: { VERA_ROOT: root }, cleanup: async () => { await registry.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("the options: a number where seconds go, and each option only on the command it belongs to", () => {
  assert.deepEqual(parseUpdateArgs("update", ["--to", "1.2.3", "--drain", "30", "--dry-run"]), { to: "1.2.3", drain: "30", dryRun: true });
  assert.throws(() => parseUpdateArgs("update", ["--drain", "soon"]), UsageError);
  assert.throws(() => parseUpdateArgs("rollback", ["--to", "1.0.0"]), /does not take --to/);
  assert.throws(() => parseUpdateArgs("update", ["--allow-downtime"]), /belongs to rollback/);
  assert.throws(() => parseUpdateArgs("update", ["--bogus"]), /unknown option/);
});

test("an update reads the release from the registry, pulls its images by digest with the installation's login, and runs the rest in the release's own services image", async () => {
  const w = await installation();
  try {
    writeFileSync(join(w.L.credentialDir, "registry-login"), "user: puller\ntoken: pull-token\n");
    const code = await runStart("update", {}, { env: w.env, log: w.io.log, io: w.io });
    assert.equal(code, 0);
    const login = w.calls.find((c) => /^docker login /.test(c.line));
    assert.ok(login && login.input === "pull-token" && !login.line.includes("pull-token"), "the token goes on stdin, never in an argument");
    assert.match(login.env.DOCKER_CONFIG, /vera-registry-login-/, "in a directory of its own, which is removed afterwards");
    const pulls = w.calls.filter((c) => /^docker pull /.test(c.line));
    assert.equal(pulls.length, 3);
    for (const pull of pulls) assert.match(pull.line, /@sha256:2{64}$/, "by the digest the release names, never a tag");
    const apply = w.calls.at(-1).line;
    assert.match(apply, /^docker run --rm --network host .* r\/vera-services@sha256:2{64} node src\/cli\/bin\/veractl\.mjs update --apply --root /, "the release's own image applies it");
    const plan = readJson(w.p.plan);
    assert.equal(plan.kind, "update");
    assert.equal(plan.target.version, "1.1.0");
    assert.equal(readJson(w.p.status).outcome, "running");
  } finally {
    await w.cleanup();
  }
});

test("the first process pulls no run image, and the sandbox's Chrome variant only where the tenant asks for it", async () => {
  const release = releaseOf("1.1.0", "2");
  for (const kind of ["sandbox-chrome", "runner", "runner-chrome"]) release.images[kind] = `r/vera-${kind}@${digest("2")}`;
  for (const [tenant, chrome] of [["id: t\n", false], ["id: t\nsandbox:\n  chrome: true\n", true]]) {
    const w = await installation({ published: [release] });
    try {
      writeFileSync(join(w.L.tenantDir, "tenant.yaml"), tenant);
      assert.equal(await runStart("update", {}, { env: w.env, log: w.io.log, io: w.io }), 0);
      const pulled = w.calls.filter((c) => /^docker pull /.test(c.line)).map((c) => c.line);
      assert.deepEqual([pulled.some((l) => l.includes("vera-runner")), pulled.some((l) => l.includes("vera-sandbox-chrome"))], [false, chrome]);
    } finally {
      await w.cleanup();
    }
  }
});

test("--to names the release, and a release that is not newer, or does not exist, is refused before anything is pulled", async () => {
  const w = await installation({ running: "1.1.0", published: ["1.0.0", "1.1.0"] });
  try {
    await assert.rejects(runStart("update", { to: "1.1.0" }, { env: w.env, log: w.io.log, io: w.io }), /already runs 1\.1\.0/);
    await assert.rejects(runStart("update", { to: "1.0.0" }, { env: w.env, log: w.io.log, io: w.io }), /older than 1\.1\.0.*rollback/);
    await assert.rejects(runStart("update", { to: "9.9.9" }, { env: w.env, log: w.io.log, io: w.io }), /there is no release 9\.9\.9/);
    assert.equal(w.calls.length, 0, "nothing was pulled or started");
  } finally {
    await w.cleanup();
  }
});

test("a dry run says what would happen and starts nothing", async () => {
  const w = await installation();
  try {
    const code = await runStart("update", { dryRun: true }, { env: w.env, log: w.io.log, io: w.io });
    assert.equal(code, 0);
    assert.equal(w.calls.length, 0);
    assert.ok(w.logs.some((l) => /1\.0\.0 -> 1\.1\.0/.test(l)));
    assert.ok(w.logs.some((l) => /steps: resolve, pull, snapshot, files, migrate, render, data, volumes, services, browsers, candidate, switch, check, drain-old, replace-head, switch-back, drain-next, retire-agents, finish/.test(l)));
  } finally {
    await w.cleanup();
  }
});

test("a rollback goes to the release the last update replaced, and with none to go to it says so", async () => {
  const none = await installation();
  try {
    await assert.rejects(runStart("rollback", {}, { env: none.env, log: none.io.log, io: none.io }), /no earlier release/);
  } finally {
    await none.cleanup();
  }
  const w = await installation({ running: "1.1.0", previous: { version: "1.0.0", images: { head: `r/librechat@${digest("1")}`, services: `r/vera-services@${digest("1")}`, worker: `r/vera-worker@${digest("1")}` } } });
  try {
    assert.equal(await runStart("rollback", {}, { env: w.env, log: w.io.log, io: w.io }), 0);
    const plan = readJson(w.p.plan);
    assert.equal(plan.kind, "rollback");
    assert.equal(plan.target.version, "1.0.0");
    assert.match(w.calls.at(-1).line, /r\/vera-services@sha256:1{64} node src\/cli\/bin\/veractl\.mjs update --apply/, "the release it returns to does the work");
  } finally {
    await w.cleanup();
  }
});

test("an old release record that says an update stopped at the agent service is read as an installation like any other: the registry is asked and nothing is resumed", async () => {
  const w = await installation({ running: "1.1.0", pending: ["agents"], published: [] });
  try {
    await assert.rejects(runStart("update", {}, { env: w.env, log: w.io.log, io: w.io }), /no release is published/);
    assert.equal(readJson(w.p.plan), null, "no plan was written");
  } finally {
    await w.cleanup();
  }
});

test("--wait-agents is not an option any more", () => {
  assert.throws(() => parseUpdateArgs("update", ["--wait-agents", "60"]), /unknown option --wait-agents/);
  assert.doesNotMatch(UPDATE_USAGE, /wait-agents|coding agents/);
});

test("one update at a time: a running one, alive by its heartbeat, refuses a second", async () => {
  const w = await installation();
  try {
    writeFileSync(w.p.status, JSON.stringify({ outcome: "running", heartbeat: new Date().toISOString() }));
    await assert.rejects(runStart("update", {}, { env: w.env, log: w.io.log, io: w.io }), /already running/);
    writeFileSync(w.p.status, JSON.stringify({ outcome: "running", heartbeat: new Date(Date.now() - 10 * 60_000).toISOString() }));
    assert.equal(await runStart("update", {}, { env: w.env, log: w.io.log, io: w.io }), 0, "a dead updater's status does not hold the next one");
  } finally {
    await w.cleanup();
  }
});

test("`version` says what runs, what a rollback returns to and whether a newer release is published, and an unreachable registry is a sentence, not a failure", async () => {
  const w = await installation({ previous: { version: "0.9.0", images: {} } });
  try {
    await runVersion({ check: true }, { env: w.env, log: w.io.log });
    const text = w.logs.join("\n");
    assert.match(text, /Running 1\.0\.0, since 2026-01-01/);
    assert.match(text, /A rollback returns to 0\.9\.0/);
    assert.match(text, /1\.1\.0 is available/);
    await w.registry.close();
    w.logs.length = 0;
    await runVersion({ check: true }, { env: w.env, log: w.io.log });
    assert.match(w.logs.join("\n"), /Could not look for a newer release/);
    w.logs.length = 0;
    await runVersion({ json: true }, { env: w.env, log: w.io.log });
    assert.equal(JSON.parse(w.logs[0]).running.version, "1.0.0");
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test("an installation made before releases had versions has none, and can still update", async () => {
  const w = await installation({ running: null });
  try {
    await runVersion({}, { env: w.env, log: w.io.log });
    assert.match(w.logs.join("\n"), /Running no version \(installed before releases had one\)/);
    assert.equal(await runStart("update", {}, { env: w.env, log: w.io.log, io: w.io }), 0, "any release is newer than none");
    assert.equal(readFileSync(w.p.plan, "utf8").includes('"1.1.0"'), true);
  } finally {
    await w.cleanup();
  }
});

const composeWith = (openwa, hindsight) => `services:\n  openwa:\n    image: ghcr.io/o/openwa:${openwa}\n  hindsight:\n    image: ghcr.io/v/hindsight:${hindsight}\n`;
async function rollbackFrom({ now, before }) {
  const w = await installation({ running: "1.1.0", previous: { version: "1.0.0", images: { head: `r/librechat@${digest("1")}`, services: `r/vera-services@${digest("1")}`, worker: `r/vera-worker@${digest("1")}` } } });
  mkdirSync(join(w.L.product, "deploy/compose"), { recursive: true });
  writeFileSync(join(w.L.product, "deploy/compose/compose.yml"), composeWith(...now));
  mkdirSync(join(w.p.previousDir, "product/deploy/compose"), { recursive: true });
  writeFileSync(join(w.p.previousDir, "product/deploy/compose/compose.yml"), composeWith(...before));
  return w;
}

test("a rollback across a release that moved OpenWA's or Hindsight's image is refused before anything is pulled or written, naming the release", async () => {
  const w = await rollbackFrom({ now: ["0.34.0", "1.2.1"], before: ["0.23.7", "0.9.2"] });
  try {
    const status = readFileSync(w.p.release, "utf8");
    await assert.rejects(runStart("rollback", {}, { env: w.env, log: w.io.log, io: w.io }), (err) => err.code === "refused" && /cannot go back past release 1\.1\.0: it moved openwa openwa:0\.23\.7 to openwa:0\.34\.0, hindsight hindsight:0\.9\.2 to hindsight:1\.2\.1/.test(err.message));
    assert.equal(w.calls.length, 0, "no image pulled, no container started");
    assert.equal(readJson(w.p.plan), null, "no plan written");
    assert.equal(readFileSync(w.p.release, "utf8"), status, "the installation still says it runs 1.1.0");
  } finally {
    await w.cleanup();
  }
});

test("a rollback across a release that left both images as they were goes on", async () => {
  const w = await rollbackFrom({ now: ["0.34.0", "1.2.1"], before: ["0.34.0", "1.2.1"] });
  try {
    assert.equal(await runStart("rollback", {}, { env: w.env, log: w.io.log, io: w.io }), 0);
    assert.equal(readJson(w.p.plan).kind, "rollback");
  } finally {
    await w.cleanup();
  }
});

test("a rollback across a release that re-embedded Hindsight's vectors is refused before anything is pulled or written, though no image moved", async () => {
  const w = await rollbackFrom({ now: ["0.34.0", "1.2.1"], before: ["0.34.0", "1.2.1"] });
  try {
    writeFileSync(w.p.release, JSON.stringify({ ...readJson(w.p.release), reembedded: true }));
    await assert.rejects(runStart("rollback", {}, { env: w.env, log: w.io.log, io: w.io }), (err) => err.code === "refused" && /cannot go back past release 1\.1\.0: it moved Hindsight's embedding model/.test(err.message));
    assert.equal(w.calls.length, 0, "no image pulled, no container started");
    assert.equal(readJson(w.p.plan), null, "no plan written");
  } finally {
    await w.cleanup();
  }
});

test("a rollback is refused by the model the two records name, though the flag that says it was lost: a release that ran another model than the one before it, and a release before the model was written down ran the image's own", async () => {
  const ONNX = "onnx:intfloat/multilingual-e5-small:onnx/model_qint8_avx512_vnni.onnx";
  for (const [running, previous, refused, label] of [
    [{ embedding: ONNX }, {}, true, "the record of a release from before the model was written down"],
    [{ embedding: ONNX }, { embedding: "local:default" }, true, "an earlier release on another model"],
    [{ embedding: ONNX }, { embedding: ONNX }, false, "the same model: nothing the older release cannot read"],
    [{}, {}, false, "neither record knows of a model: both are from before"],
  ]) {
    const w = await rollbackFrom({ now: ["0.34.0", "1.2.1"], before: ["0.34.0", "1.2.1"] });
    try {
      writeFileSync(w.p.release, JSON.stringify({ ...readJson(w.p.release), ...running }));
      writeFileSync(w.p.previousRelease, JSON.stringify({ ...readJson(w.p.previousRelease), ...previous }));
      const go = runStart("rollback", {}, { env: w.env, log: w.io.log, io: w.io });
      if (refused) await assert.rejects(go, (err) => err.code === "refused" && /it moved Hindsight's embedding model/.test(err.message), label);
      else assert.equal(await go, 0, label);
    } finally {
      await w.cleanup();
    }
  }
});

test("a request that names its own deadline keeps it, and one that names none gets the default: the browsers step's wait is not cut to ten seconds", async () => {
  const slow = createServer((_req, res) => setTimeout(() => res.end("up"), 300));
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${slow.address().port}/`;
  try {
    const fetchWith = withDefaultTimeout(fetch, 50);
    assert.equal(await (await fetchWith(url, { signal: AbortSignal.timeout(5000) })).text(), "up", "a start that takes 300 ms is waited for when its caller allows 5 s");
    await assert.rejects(fetchWith(url), (err) => err.name === "TimeoutError", "a probe that names no deadline is cut at the default");
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});
