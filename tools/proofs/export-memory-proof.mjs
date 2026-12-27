// An export at the size of a real installation, each side in a container of its own with the limit a service has (512 MB), its memory peak printed:
// a service gives 80,000 memories (and, for the workspace, 2 GB of files) and the head writes chats, spending and records of the same order into the
// archive. Run by hand: `node tools/proofs/export-memory-proof.mjs <node image>`.
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);
const bundleFile = join(ROOT, "apps/librechat/api/server/services/tenantExportBundle.js");
const ADA = "a".repeat(24);
const MEMORIES = 80_000;
/** The process at its largest; the container's own figure beside it counts the file cache too, which the kernel takes back when it needs it. */
const peak = () => `${Math.round(process.resourceUsage().maxRSS / 1024)} MB of the process (${Math.round(Number(readFileSync("/sys/fs/cgroup/memory.peak", "utf8")) / 1024 / 1024)} MB of the container, file cache included)`;

/** In the container: a service's door with its real exporters, and the container's memory peak at `/peak`. */
async function service(name, hindsight, dir) {
  const { createErasureRoute } = await import("../../src/erasure/route.mjs");
  const { testIdentity } = await import("../../src/secrets/identity.fixture.mjs");
  const { readServiceIdentityKey } = await import("../../src/secrets/identity-service.mjs");
  const exporters =
    name === "memory"
      ? (await import("../../src/services/memory-gate/export.mjs")).memoryExporters({ tenant: () => ({ id: "t", access: { owner: "ada@example.com", ownerUserId: ADA }, servers: [{ name: "memory", memory: "personal", identity: "me-t" }] }), hindsightUrl: hindsight, hindsightKey: "k" })
      : (await import("../../src/services/workspace/export.mjs")).workspaceExporters({ dir });
  const keys = testIdentity("t");
  const route = createErasureRoute({ tenant: () => ({ id: "t", access: { owner: "ada@example.com", ownerUserId: ADA } }), key: () => readServiceIdentityKey("t"), secret: () => "k".repeat(64), erase: async () => ({}), remaining: async () => ({}), exporters });
  const { signIdentity, IDENTITY_HEADER } = await import("../../src/secrets/identity.mjs");
  createServer(async (req, res) => {
    if (await route(req, res)) return;
    if (req.url === "/peak") return res.end(peak());
    res.end(JSON.stringify({ [IDENTITY_HEADER]: signIdentity({ uid: ADA, email: "ada@example.com", aud: "export" }, keys.head) }));
  }).listen(8399, "127.0.0.1", () => process.stdout.write("listening\n"));
}

/** A cursor over `count` records made as they are read, as the database hands them over. */
function cursor(count, make) {
  let at = 0;
  let most = count;
  const self = {
    sort: () => self,
    batchSize: () => self,
    limit: (n) => ((most = Math.min(count, n)), self),
    hasNext: async () => at < most,
    toArray: async () => Array.from({ length: most }, (_, i) => make(i)),
    async *[Symbol.asyncIterator]() {
      while (at < most) yield make(at++);
    },
  };
  return self;
}

/** In the container: the head's own parts into a staging folder, then the archive. */
async function head(work) {
  const { createStaging, zip } = require(bundleFile);
  const { EXPORTERS } = require(join(dirname(bundleFile), "tenantExportHead.js"));
  const staging = createStaging(work, { limit: 4 * 1024 ** 3 });
  const words = "word ".repeat(200);
  const sizes = { Conversation: 800, Message: 100, Transaction: 200_000, MemoryEntry: 20_000, MachineCall: 100_000, ScheduleRun: 50_000 };
  const db = {
    collection: (name) => ({
      findOne: async () => ({ email: "ada@example.com" }),
      find: () => cursor(sizes[name] ?? 0, (i) => ({ _id: i, conversationId: `c${i}`, title: `Chat ${i}`, text: words, value: words, createdAt: new Date(0), model: "m", tokenValue: -i })),
    }),
  };
  const ctx = { userId: ADA, ids: [ADA], db, models: (name) => name, files: { list: async () => [] } };
  for (const exporter of Object.values(EXPORTERS)) await exporter(ctx, staging);
  await zip(staging.files, join(work, "export.zip"));
  process.stdout.write(`head: ${staging.files.length} files, 80,000 messages, 200,000 spendings; memory peak ${peak()}\n`);
}

async function drive(image) {
  const temp = mkdtempSync(join(tmpdir(), "export-proof-"));
  const mounts = [...new Set([ROOT, resolve(ROOT, "../base"), temp])].flatMap((dir) => ["-v", `${dir}:${dir}`]);
  const docker = (args, name) => ["run", "--rm", "--name", name, "--network", "host", "--memory", "512m", "--memory-swap", "512m", ...mounts, "-e", `HOME=${temp}`, "--entrypoint", "node", image, fileURLToPath(import.meta.url), ...args];
  try {
    const hindsight = createServer((req, res) => {
      const url = new URL(req.url, "http://hindsight");
      const answer = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (url.pathname.endsWith("/banks")) return answer({ banks: [{ bank_id: "me-t" }] });
      if (url.pathname.endsWith("/mental-models")) return answer({ items: [] });
      const [type, offset, limit] = [url.searchParams.get("type"), Number(url.searchParams.get("offset")), Number(url.searchParams.get("limit"))];
      const held = type === "world" ? MEMORIES : 0;
      // About what a memory of a real archive weighs on the wire.
      answer({ items: Array.from({ length: Math.max(0, Math.min(limit, held - offset)) }, (_, i) => ({ id: offset + i, text: `memory ${offset + i} ${"x".repeat(900)}`, tags: ["a", "b"] })) });
    });
    await new Promise((done) => hindsight.listen(8398, "127.0.0.1", done));
    const files = join(temp, "ws", "people", `u-${ADA}`, "files", "vera");
    mkdirSync(files, { recursive: true });
    for (let i = 0; i < 400; i += 1) writeFileSync(join(files, `${i}.bin`), Buffer.alloc(5 * 1024 * 1024, i % 251));
    const { createStaging, readBundle } = require(bundleFile);
    for (const [name, what] of [["memory", "80,000 memories"], ["workspace", "2 GB of files"]]) {
      const child = spawn("docker", docker(["service", name, "http://127.0.0.1:8398", join(temp, "ws")], `export-proof-${name}`), { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise((done, fail) => (child.stdout.once("data", done), child.once("exit", fail)));
      const headers = await (await fetch("http://127.0.0.1:8399/identity")).json();
      const work = join(temp, name);
      mkdirSync(work);
      const staging = createStaging(work, { limit: 4 * 1024 ** 3 });
      const started = Date.now();
      const results = await readBundle((await fetch("http://127.0.0.1:8399/export", { method: "POST", headers })).body, staging);
      const bytes = staging.files.reduce((sum, file) => sum + file.size, 0);
      process.stdout.write(`${name}: ${what}, ${Math.round(bytes / 1024 / 1024)} MB given in ${Math.round((Date.now() - started) / 1000)} s, ${JSON.stringify(results)}; memory peak ${await (await fetch("http://127.0.0.1:8399/peak")).text()}\n`);
      execFileSync("docker", ["rm", "-f", `export-proof-${name}`], { stdio: "ignore" });
      child.kill("SIGKILL");
      rmSync(work, { recursive: true, force: true });
    }
    const work = join(temp, "head");
    mkdirSync(work);
    process.stdout.write(await new Promise((done, fail) => execFile("docker", docker(["head", work], "export-proof-head"), (error, stdout, stderr) => (error ? fail(new Error(stderr || error.message)) : done(stdout)))));
    hindsight.close();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "service") await service(...rest);
else if (mode === "head") await head(rest[0]);
else await drive(mode);
