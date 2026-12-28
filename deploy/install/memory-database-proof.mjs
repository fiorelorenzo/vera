#!/usr/bin/env node
// The memory on a database of its own, with real containers: the nightly `memory-database` lane. The pinned Hindsight as compose.yml declares it and a pgvector server take the
// release's own code through: memory written outside, a backup of it, a restore over what was written since, and the move back to the bundled database and out again. Invented
// memories, a model double of this file's own. It needs a Docker daemon nobody else uses: it takes the names of an installation (`vera-hindsight`, `vera-memory`).
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { HINDSIGHT_NETWORK, hindsightEnv } from "../../src/services/memory-gate/hindsight-compose.mjs";
import { installContext } from "../../src/install/backup/context.mjs";
import { createDocker } from "../../src/install/backup/docker.mjs";
import { createArchiveWriter } from "../../src/install/backup/format.mjs";
import { buildManifest } from "../../src/install/backup/manifest.mjs";
import { restoreBackup } from "../../src/install/backup/restore.mjs";
import { installPlan } from "../../src/install/backup/sources.mjs";
import { moveMemory } from "../../src/install/memory-move.mjs";
import { hindsightCredentials } from "../../src/install/render-compose.mjs";
import { claimOutsideDatabase, settleDatabase } from "../../src/install/update/database-stamp.mjs";

const SERVER_IMAGE = "pgvector/pgvector:0.8.5-pg18@sha256:12a379b47ad65289572ea0756efc11b7c241a6662833e8af7038cd3b73d647e0";
const SERVER = "memory-db-proof";
const KEY = `proof-${"k".repeat(32)}`;
const DATABASE_URL = `postgresql://hindsight_app:proof-only@${SERVER}:5432/hindsight?sslmode=disable`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const repository = fileURLToPath(new URL("../../", import.meta.url));

let failed = 0;
const check = (ok, what) => {
  process.stdout.write(`${ok ? "  ok  " : "  FAIL"} ${what}\n`);
  if (!ok) failed += 1;
};
const sh = (args) => new Promise((resolve, reject) => {
  const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  child.on("close", (code) => (code ? reject(new Error(`docker ${args.slice(0, 6).join(" ")}: ${err.slice(-1500)}`)) : resolve(out.trim())));
});
const psql = (sql, database = "hindsight") => sh(["exec", SERVER, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-Atc", sql]);

/** A memory is sent between these, and the extraction below gives it back as the one fact of its chunk. */
const OPEN = "[[MEM]]";
const CLOSE = "[[/MEM]]";
const double = createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const said = (body.messages ?? []).filter((m) => m.role !== "system").map((m) => (Array.isArray(m.content) ? m.content.map((b) => b.text ?? "").join("\n") : String(m.content ?? ""))).join("\n");
    const facts = said.split(OPEN).slice(1).map((part) => ({ what: part.split(CLOSE)[0], when: "N/A", where: "N/A", who: "N/A", why: "N/A", fact_type: "world", fact_kind: "conversation", entities: [] }));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "chatcmpl", object: "chat.completion", created: 0, model: body.model, choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ facts }) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
});

const work = mkdtempSync(join(tmpdir(), "memory-database-proof-"));
const state = join(work, "state");
const config = join(work, "config");
const tenantDir = join(config, "tenants", "vera");
const clientsDir = join(config, "credentials");
const product = join(work, "product");
for (const dir of [state, tenantDir, join(clientsDir, "vera"), join(product, "deploy/compose")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(clientsDir, "vera", "db.url"), `${DATABASE_URL}\n`);

const nameDatabase = (outside) => writeFileSync(join(tenantDir, "tenant.yaml"), YAML.stringify({
  id: "vera",
  features: { memory: true },
  ...(outside ? { memory: { database: { url: "DB" } } } : {}),
  credentials: { DB: "db.url", DOUBLE_KEY: "key" },
  models: { providers: [{ id: "double", kind: "openai-compatible", baseURL: `http://host.docker.internal:${double.address().port}/v1`, credential: "DOUBLE_KEY" }], routing: { memoryAgent: "double/proof-model" } },
}));

/** An installation of Hindsight alone: its service as compose.yml declares it, on a network the proof made. */
function makeInstallation() {
  const declared = YAML.parse(readFileSync(join(repository, "deploy/compose/compose.yml"), "utf8")).services.hindsight;
  const kept = Object.fromEntries(["image", "container_name", "user", "cap_drop", "security_opt", "init", "mem_limit", "shm_size", "pids_limit", "stop_grace_period"].map((key) => [key, declared[key]]));
  writeFileSync(join(product, "deploy/compose/compose.yml"), YAML.stringify({
    name: "vera",
    services: { hindsight: { ...kept, env_file: ["hindsight.env"], healthcheck: { ...declared.healthcheck, interval: "5s" }, volumes: ["hindsight-data:/home/hindsight/.pg0"], ports: ["127.0.0.1:18888:8888"], extra_hosts: ["host.docker.internal:host-gateway"], networks: ["memory"] } },
    volumes: { "hindsight-data": {} },
    networks: { memory: { external: true, name: HINDSIGHT_NETWORK.name } },
  }));
  const helper = /^ARG NODE_IMAGE=(\S+)/m.exec(readFileSync(join(repository, "deploy/install/Dockerfile"), "utf8"))[1];
  writeFileSync(join(state, "compose.env"), [`VERA_STATE=${state}`, `VERA_REPO=${product}`, `VERA_DATA=${work}/data`, `VERA_PUSH_STATE=${work}/push`, `VERA_HOME=${work}`, `VERA_SVC_HOME=${work}/svc`,
    `VERA_CONFIG_HOME=${config}`, "VERA_TENANT_ID=vera", `VERA_TENANT_DIR=${tenantDir}`, `VERA_CLIENTS_DIR=${clientsDir}`, `VERA_SERVICES_IMAGE=${helper}`].join("\n"));
}

const composeArgs = ["compose", "-f", join(product, "deploy/compose/compose.yml"), "--project-directory", state, "--env-file", join(state, "compose.env")];
const docker = createDocker();
const healthy = async () => {
  for (let tries = 0; ; tries += 1) {
    try {
      if ((await fetch("http://127.0.0.1:18888/health", { signal: AbortSignal.timeout(5000) })).ok) return;
    } catch { /* not listening yet */ }
    if (tries > 600) throw new Error(await sh(["logs", "--tail", "60", "vera-hindsight"]));
    await sleep(1000);
  }
};
/** The memory's part of a render, through the same refusal every render goes through. */
const render = async () => {
  const tenant = YAML.parse(readFileSync(join(tenantDir, "tenant.yaml"), "utf8"));
  const database = tenant.memory?.database ? hindsightCredentials(tenant, clientsDir) : null;
  const next = `${hindsightEnv(tenant, { read: (ref) => (ref === "DB" ? database(ref) : KEY) })}HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false\n`;
  const file = join(state, "hindsight.env");
  settleDatabase({ state, previousEnv: existsSync(file) ? readFileSync(file, "utf8") : null, nextEnv: next });
  writeFileSync(file, next, { mode: 0o600 });
};
const up = async () => {
  const unasked = await claimOutsideDatabase({ state, tenantId: "vera", composeArgs, project: "vera", exec: (args, options) => docker.run(args, options), log: () => {} });
  if (unasked) throw new Error(unasked);
  await sh([...composeArgs, "up", "-d"]);
  await healthy();
  return { exitCode: 0 };
};
const move = () => moveMemory({ stateDir: state, docker, deps: { render, up }, replace: true, log: (line) => process.stdout.write(`      ${line}\n`) });

const api = async (path, body) => {
  const response = await fetch(`http://127.0.0.1:18888/v1/default/banks/${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${(await response.text()).slice(0, 400)}`);
  return response.json();
};
const remember = (contents) => api("owner/memories", { async: false, items: contents.map((content) => ({ content: `${OPEN}${content}${CLOSE}` })) });
const recalls = async (word) => (await api("owner/memories/recall", { query: word, budget: "mid" })).results.some((result) => result.text.includes(word));

/** A backup that holds the memory alone, made by the backup's own step for it and written as the archive is. */
async function backUp(file) {
  const [step] = (await installPlan(installContext({ stateDir: state }), { docker })).filter((s) => s.meta.kind === "postgres");
  const chunks = [];
  for await (const chunk of await step.open()) chunks.push(chunk);
  const out = createWriteStream(file);
  const writer = await createArchiveWriter(out, { passphrase: "a passphrase of the proof" });
  await writer.addBuffer({ kind: "manifest", key: "manifest" }, Buffer.from(JSON.stringify(buildManifest({ tenantId: "vera", entries: [step.meta] }))));
  await writer.addBuffer(step.meta, Buffer.concat(chunks));
  await writer.close();
  return step.meta;
}

try {
  await new Promise((resolve) => double.listen(0, "0.0.0.0", resolve));
  makeInstallation();
  await sh(["network", "create", "--subnet", HINDSIGHT_NETWORK.subnet, "--gateway", HINDSIGHT_NETWORK.gateway, HINDSIGHT_NETWORK.name]);
  await sh(["run", "-d", "--name", SERVER, "--network", HINDSIGHT_NETWORK.name, "-e", "POSTGRES_PASSWORD=admin-only", SERVER_IMAGE]);
  for (let tries = 0; !(await sh(["exec", SERVER, "pg_isready", "-h", "127.0.0.1"]).then(() => true, () => false)); tries += 1) {
    if (tries > 60) throw new Error("the database server did not start");
    await sleep(1000);
  }
  await psql("create role hindsight_app login password 'proof-only'", "postgres");
  await psql("create database hindsight owner hindsight_app", "postgres");
  await psql("create extension vector");

  process.stdout.write("Memory outside\n");
  nameDatabase(true);
  await render();
  await up();
  await remember(Array.from({ length: 100 }, (_, i) => `Ada keeps item Qorword${i} of project Alder on shelf ${i}.`));
  check((await recalls("Qorword7")) && (await psql("select state from vera_installation")) === "serving", "an installation on the outside database holds memories, marked as serving");

  process.stdout.write("Its backup, and a restore over what was written since\n");
  const archive = join(work, "memory.asbk");
  const meta = await backUp(archive);
  check(meta.database === `${SERVER}:5432/hindsight`, `the backup dumps the outside database: ${meta.database}`);
  await remember(["Ada keeps item Qorword500 of project Alder on shelf 500."]);
  const restored = await restoreBackup({ open: () => createReadStream(archive), secret: { passphrase: "a passphrase of the proof" }, stateDir: state, docker, deps: { render, up }, force: true, skipUp: true, log: () => {} });
  await up();
  check(restored.applied.includes("postgres:hindsight") && (await recalls("Qorword7")) && !(await recalls("Qorword500")), "restored: what the copy held is there, what was written after it is not");

  process.stdout.write("Back to the bundled database, and out again\n");
  nameDatabase(false);
  const back = await move();
  check(back.to === "bundled" && (await recalls("Qorword7")), `moved back: ${back.digest}`);
  check((await psql("select state from vera_installation")) === "retired", "the database it left is marked retired");
  await remember(["Ada keeps item Qorword900 of project Alder on shelf 900."]);
  nameDatabase(true);
  const again = await move();
  check(again.to === `${SERVER}:5432/hindsight` && (await recalls("Qorword900")), `and out again: ${again.digest}`);
  // What the move says to run to be rid of the bundled copy it left.
  await sh(["exec", "vera-hindsight", "rm", "-rf", "/home/hindsight/.pg0/instances"]);
  await sh(["restart", "vera-hindsight"]);
  await healthy();
  check(await recalls("Qorword900"), "removing the copy left in the volume leaves Hindsight serving from the outside database");
  nameDatabase(false);
  check((await move()).to === "bundled" && (await recalls("Qorword900")), "and the way back still works from an emptied volume");
} catch (err) {
  process.stderr.write(`${err.stack ?? err}\n`);
  failed += 1;
}
double.close();
process.stdout.write(failed === 0 ? "memory database proof passed\n" : `memory database proof FAILED: ${failed} check(s)\n`);
process.exit(failed === 0 ? 0 : 1);
