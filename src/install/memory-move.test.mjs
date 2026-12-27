// `veractl memory move` against a double of the engine: what it does in which order, and what a move that fails leaves behind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { MoveError, moveMemory, parseMemoryArgs } from "./memory-move.mjs";

const DIGEST = `600 ${"a".repeat(32)}`;
const OUTSIDE = "postgresql://app@db.example.test/memory";
const BUNDLED_ENV = "HINDSIGHT_API_LLM_MODEL=m1\n";

/**
 * An installation whose memory is rendered where `from` says (null: bundled) and whose tenant file puts it where `to` says, and an engine that answers for its databases. `copied` is what
 * the target says it holds after the load, `held` what it held before.
 */
function world({ from = null, to = OUTSIDE, copied = DIGEST, held = "0", standing = "serving" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "move-"));
  const state = join(root, "state");
  const config = join(root, "config");
  const product = join(root, "product");
  const tenantDir = join(config, "tenants", "vera");
  for (const dir of [state, tenantDir, join(config, "credentials", "vera"), join(product, "deploy/compose")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(product, "deploy/compose/compose.yml"), "name: vera\nservices:\n  hindsight:\n    image: hindsight:1\nvolumes:\n  hindsight-data:\n");
  writeFileSync(join(tenantDir, "tenant.yaml"), `id: vera\nfeatures:\n  memory: true\ncredentials:\n  DB: db.url\n${to === null ? "" : "memory:\n  database:\n    url: DB\n"}`);
  if (to !== null) writeFileSync(join(config, "credentials", "vera", "db.url"), `${to}\n`);
  writeFileSync(join(state, "compose.env"), [`VERA_STATE=${state}`, `VERA_REPO=${product}`, `VERA_DATA=${root}/data`, `VERA_PUSH_STATE=${root}/push`, `VERA_HOME=${root}`, `VERA_SVC_HOME=${root}/svc`,
    `VERA_CONFIG_HOME=${config}`, "VERA_TENANT_ID=vera", `VERA_TENANT_DIR=${tenantDir}`, `VERA_CLIENTS_DIR=${join(config, "credentials")}`, "VERA_SERVICES_IMAGE=services:test"].join("\n"));
  const envText = from === null ? BUNDLED_ENV : `${BUNDLED_ENV}HINDSIGHT_API_DATABASE_URL=${from}\n`;
  writeFileSync(join(state, "hindsight.env"), envText);
  if (from !== null) {
    mkdirSync(join(state, "update"), { recursive: true });
    writeFileSync(join(state, "update", "hindsight-database.json"), JSON.stringify({ database: "db.example.test:5432/memory", claim: "11111111-1111-4111-8111-111111111111" }));
  }

  const calls = [];
  const note = (args) => calls.push(args.join(" "));
  const answer = (args) => {
    const line = args.join(" ");
    if (line.includes("pg_database_size")) return "1000|180004\n";
    if (line.includes("pg_extension")) return "t\n";
    if (line.includes("to_regclass('public.memory_units')")) return `${held}\n`;
    if (line.includes("/row/s/text()")) return `${standing}\n`;
    if (line.includes("string_agg(t.tablename")) return `${line.includes("--entrypoint python3") === (to === null) ? copied : DIGEST}\n`;
    if (line.includes("du -sk")) return "1000\n999999999\n";
    return "";
  };
  // A process killed at the first call `dies` matches: that one and every one after it never happen.
  let dies = null;
  let dead = false;
  const left = join(root, "left-by-the-kill");
  const alive = (args) => {
    if (!dead && dies !== null && dies.test(args.join(" "))) {
      dead = true;
      // What a killed process leaves is the disk as it is now: nothing it would do while unwinding.
      cpSync(state, left, { recursive: true });
    }
    if (dead) throw new Error("killed");
  };
  const docker = {
    async run(args) { alive(args); note(args); return { code: 0, stdout: args[0] === "wait" ? "0\n" : "", stderr: "" }; },
    async must(args) {
      alive(args);
      note(args);
      if (args.includes("pg_dump") && args.includes("psql") === false && args.join(" ").includes(":/dump ")) {
        const dir = /-v (\S+):\/dump /.exec(args.join(" "))[1];
        writeFileSync(join(dir, args.find((a) => a.startsWith("--file=/dump/")).slice("--file=/dump/".length)), "the dump");
      }
      return { code: 0, stdout: answer(args), stderr: "" };
    },
    source(args) { alive(args); note(args); return Readable.from([Buffer.from("the dump")]); },
    async sink(args, _what, readable) {
      try {
        alive(args);
      } catch (err) {
        readable.on("error", () => {}).destroy();
        throw err;
      }
      note(args);
      let bytes = "";
      for await (const chunk of readable) bytes += chunk;
      assert.equal(bytes, "the dump");
    },
    async volumeLabels() { return {}; },
    async removeContainers() {},
    async emptyVolume(volume) { calls.push(`empty-volume ${volume}`); },
    async healthOf() { return "healthy"; },
    async stop(names) { calls.push(`stop ${names.join(",")}`); },
  };
  const rendered = [];
  const deps = {
    // As the real one: the URL of the database the tenant names, or none.
    render: async () => { rendered.push("render"); writeFileSync(join(state, "hindsight.env"), to === null ? BUNDLED_ENV : `${BUNDLED_ENV}HINDSIGHT_API_DATABASE_URL=${to}\n`); calls.push("render"); },
    up: async () => (calls.push("up"), { exitCode: 0 }),
  };
  const at = (re) => calls.findIndex((c) => re.test(c));
  const read = (file) => readFileSync(join(state, file), "utf8");
  const move = (more) => moveMemory({ stateDir: state, docker, deps, sleep: async () => {}, ...more });
  const killedAt = async (step) => {
    dies = step;
    await assert.rejects(move(), /killed/);
    rmSync(state, { recursive: true, force: true });
    renameSync(left, state);
    // Its lock stops beating with it, and is forgotten two minutes later.
    rmSync(join(state, "memory-moving.json"), { force: true });
    dies = null;
    dead = false;
    calls.length = 0;
  };
  const record = () => JSON.parse(read("update/hindsight-database.json"));
  const tenantNames = (url) => {
    writeFileSync(join(tenantDir, "tenant.yaml"), `id: vera\nfeatures:\n  memory: true\ncredentials:\n  DB: db.url\n${url === null ? "" : "memory:\n  database:\n    url: DB\n"}`);
  };
  return { state, calls, at, read, record, envText, tenantNames, killedAt, move, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("from the bundled database to an outside one: stopped, dumped, loaded, compared, then switched and started", async () => {
  const w = world();
  try {
    assert.deepEqual(await w.move(), { from: "bundled", to: "db.example.test:5432/memory", digest: DIGEST, exitCode: 0 });
    const stop = w.at(/^compose .* stop$/);
    const dump = w.at(/--entrypoint python3[\s\S]*"pg_dump"/);
    const load = w.at(/^run .*--entrypoint pg_restore /);
    const compared = w.calls.findLastIndex((c) => c.includes("string_agg(t.tablename"));
    assert.ok(stop >= 0 && stop < dump && dump < load && load < compared && compared < w.at(/^render$/) && w.at(/^render$/) < w.at(/^up$/), w.calls.join("\n"));
    const served = w.calls.findLastIndex((c) => c.includes("--network vera-memory") && /INSERT INTO public\.vera_installation .*'serving'/.test(c));
    assert.ok(served > load, "marked serving once loaded");
    assert.deepEqual([w.record().database, w.record().state], ["db.example.test:5432/memory", "serving"]);
    const retired = w.calls.findIndex((c) => c.includes("--entrypoint python3") && c.includes("'retired'"));
    assert.ok(retired > compared, "the source is retired once the target holds the memory");
    assert.equal(existsSync(join(w.state, "update", "memory-move")), false, "nothing of the move stays on the disk");
  } finally {
    w.cleanup();
  }
});

test("a copy that is not the same is not switched to: nothing is rendered, the target is left unserved, the installation starts where it was", async () => {
  const w = world({ copied: `599 ${"b".repeat(32)}` });
  try {
    await assert.rejects(w.move(), (err) => err instanceof MoveError && /the copy is not the memory.*The memory is where it was.*started on it again/s.test(err.message));
    assert.equal(w.at(/^render$/), -1);
    assert.equal(w.read("hindsight.env"), w.envText);
    assert.ok(!w.calls.some((c) => c.includes("--network vera-memory") && /INSERT INTO public\.vera_installation .*'serving'/.test(c)), "the half-made target stays marked loading");
    assert.ok(w.at(/^compose .* up -d$/) > w.at(/--entrypoint pg_restore /));
    assert.equal(w.at(/^up$/), -1);
  } finally {
    w.cleanup();
  }
});

test("back to the bundled database: switched before Hindsight makes it anew, and switched back to the outside one if the copy is wrong", async () => {
  const ok = world({ from: OUTSIDE, to: null });
  try {
    assert.equal((await ok.move()).to, "bundled");
    const emptied = ok.at(/^empty-volume vera_hindsight-data$/);
    assert.ok(ok.at(/^render$/) < emptied && emptied < ok.at(/ up -d hindsight$/) && ok.at(/ up -d hindsight$/) < ok.at(/^run .*-i .*--entrypoint python3/));
    assert.ok(ok.at(/pg_stat_activity/) >= 0, "nobody else is on the source while it is dumped");
    assert.deepEqual([ok.record().database, ok.record().state, ok.record().claim], ["bundled", "serving", "11111111-1111-4111-8111-111111111111"]);
  } finally {
    ok.cleanup();
  }
  const bad = world({ from: OUTSIDE, to: null, copied: `1 ${"c".repeat(32)}` });
  try {
    await assert.rejects(bad.move(), /started on it again/);
    assert.equal(bad.read("hindsight.env"), bad.envText);
    assert.match(bad.read("update/hindsight-database.json"), /db\.example\.test/);
    assert.ok(!bad.calls.slice(bad.at(/^run .*-i .*--entrypoint python3/)).some((c) => c.includes("DROP OWNED")), "the source's data is never touched");
    assert.notEqual(bad.record().state, "loading");
  } finally {
    bad.cleanup();
  }
});

test("what would be refused is refused with nothing stopped: nothing to move, a target that holds memories, and a dry run changes nothing", async () => {
  const same = world({ from: OUTSIDE, to: OUTSIDE });
  const full = world({ held: "12" });
  const dry = world();
  try {
    await assert.rejects(same.move(), /already in the database db\.example\.test:5432\/memory/);
    await assert.rejects(full.move(), /holds 12 memories.*--replace/);
    assert.deepEqual(await dry.move({ dryRun: true }), { from: "bundled", to: "db.example.test:5432/memory", exitCode: 0 });
    for (const w of [same, full, dry]) assert.equal(w.at(/^compose .* stop$/), -1);
    assert.equal((await full.move({ replace: true })).digest, DIGEST);
  } finally {
    for (const w of [same, full, dry]) w.cleanup();
  }
});

test("the command takes move and its own flags, and nothing else", () => {
  assert.deepEqual(parseMemoryArgs(["move", "--tenant", "vera", "--replace", "--dry-run"]), { tenant: "vera", replace: true, dryRun: true });
  for (const argv of [[], ["copy"], ["move", "--tenant"], ["move", "--to", "x"]]) assert.throws(() => parseMemoryArgs(argv), MoveError, argv.join(" "));
});

test("a move killed at any step is served by nothing and is finished by running it again", async () => {
  for (const step of [/^compose .* stop$/, /"pg_dump"/, /DROP OWNED/, /--entrypoint pg_restore/, /INSERT INTO public\.vera_installation .*'retired'/]) {
    const w = world();
    try {
      await w.killedAt(step);
      assert.equal(w.record().state, "loading", String(step));
      assert.equal(w.read("hindsight.env"), w.envText);
      assert.equal((await w.move()).to, "db.example.test:5432/memory", String(step));
      assert.equal(w.record().state, "serving");
      assert.equal(existsSync(join(w.state, "update", "memory-move")), false);
    } finally {
      w.cleanup();
    }
  }
});

test("a move killed while the bundled database was half made is finished, or undone with the setting set back", async () => {
  const w = world({ from: OUTSIDE, to: null });
  try {
    await w.killedAt(/^run .*-i .*--entrypoint python3/);
    assert.equal(w.record().state, "loading");
    assert.notEqual(w.read("hindsight.env"), w.envText, "switched before the bundled database was made");
    assert.equal((await w.move()).to, "bundled");
    assert.equal(w.record().state, "serving");
  } finally {
    w.cleanup();
  }
  const back = world({ from: OUTSIDE, to: null });
  try {
    await back.killedAt(/^run .*-i .*--entrypoint python3/);
    back.tenantNames(OUTSIDE);
    writeFileSync(join(back.state, "..", "config", "credentials", "vera", "db.url"), `${OUTSIDE}\n`);
    const result = await back.move();
    assert.equal(result.undone, true);
    assert.equal(back.read("hindsight.env"), back.envText);
    assert.equal(back.record().database, "db.example.test:5432/memory");
    assert.notEqual(back.record().state, "loading");
    assert.ok(back.at(/INSERT INTO public\.vera_installation .*'serving'/) >= 0, "the source serves again");
  } finally {
    back.cleanup();
  }
});

test("a dry run writes nothing", async () => {
  const w = world();
  try {
    await w.move({ dryRun: true });
    assert.equal(existsSync(join(w.state, "update")), false);
    assert.ok(!w.calls.some((c) => /CREATE TABLE|INSERT INTO| stop$| create hindsight$/.test(c)), w.calls.join("\n"));
  } finally {
    w.cleanup();
  }
});
