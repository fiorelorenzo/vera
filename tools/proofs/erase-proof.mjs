#!/usr/bin/env node
// Erasing a person, proven on a throwaway installation in a Docker-in-Docker host: `install.sh` on the compose profile from the images of this checkout, two
// invented people (Ada and Bea) with items in every store the proof can fill, Ada erased through the head's own route with one service stopped and Settings
// restarted in the middle, then every file, git object, database document, search document and memory bank searched for Ada, and Bea's compared.
//
//   deploy/install/erase-proof.sh [--head-image <ref>] [--keep] [--log <file>]
//
// It needs about 12 GB of memory: it runs on a hosted runner (`.github/workflows/nightly.yml`, lane `install`). For each store of `src/erasure/registry.mjs`
// it prints what was put in for Ada and Bea, what is left of Ada and whether Bea's is unchanged. It fails on any doubt: a store it could not fill, or whose
// filling the erasure did not count, is named as not proven. The databases are searched through their own answers, not their files, which keep deleted pages.
import { spawn } from "node:child_process";
import { createWriteStream, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { createUserArgs } from "../../src/install/admin.mjs";
import { STORES } from "../../src/erasure/registry.mjs";
import { DIND_IMAGE } from "./isolation-image.mjs";
import { gone, judge } from "./erase-proof/checks.mjs";
import { HEAD_SCRIPT, MEMORY_DUMP, SEED_SCRIPT, TENANT_SCRIPT } from "./erase-proof/seed.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/vera";
const HEAD = "vera-librechat";
const ADMIN = "admin@example.test";
const { values: opts } = parseArgs({ options: { "head-image": { type: "string" }, keep: { type: "boolean", default: false }, log: { type: "string" } } });
const name = `eproof-${randomBytes(4).toString("hex")}`;
const tag = name;
const services = `vera-services:${tag}`;
const headImage = `vera-librechat:${tag}`;
const log = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
const out = (line) => {
  process.stdout.write(`${line}\n`);
  log?.write(`${line}\n`);
};

/** Runs a command; `must` throws on a non-zero exit, with the end of what it said. */
function run(cmd, args, { input, must = true, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks = { stdout: [], stderr: [] };
    for (const stream of ["stdout", "stderr"]) child[stream].on("data", (chunk) => chunks[stream].push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8") };
      if (must && result.code !== 0) reject(new Error(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(result.stderr || result.stdout).trim().split("\n").slice(-8).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}
const docker = (args, o) => run("docker", args, o);
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const after = (text, prefix, what) => {
  const line = text.split("\n").find((each) => each.startsWith(prefix));
  if (!line) throw new Error(`${what} said nothing: ${text.trim().split("\n").slice(-6).join(" | ")}`);
  return JSON.parse(line.slice(prefix.length));
};

/** The head's own code, asked with a script on stdin: nothing is written into the container. */
const head = (mode, env = {}) => dx(["docker", "exec", "-i", "-w", "/app/api", ...Object.entries({ PROOF_MODE: mode, ...env }).flatMap(([key, value]) => ["-e", `${key}=${value}`]), HEAD, "node", "-"], { input: HEAD_SCRIPT });
/** A script inside one service's own container, so its paths are that service's. */
const inService = async (container, script, env = {}) => {
  await dx(["docker", "start", container]);
  return dx(["docker", "exec", "-i", ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]), container, "node", "--input-type=module", "-"], { input: script });
};
/** A container of the services image with the installation's root, as the installer runs. */
const inInstall = (args, { input, volumes = [], user = "1000:1000" } = {}) =>
  dx(["docker", "run", "--rm", "-i", "--network", "host", "--user", user, "-v", `${ROOT}:${ROOT}`, "-v", "/root/proof:/proof", ...volumes.flatMap((v) => ["-v", v]), "-e", `VERA_ROOT=${ROOT}`, "-e", `HOME=${ROOT}/admin`, ...args.env, services, ...args.command], { input });

async function host(baseImage) {
  out("== images from this checkout, and a docker:dind with no bind mount");
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", services, "."], { cwd: REPO });
  await docker(["tag", baseImage, headImage]);
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "12g", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE]);
  for (let i = 0; i < 60 && (await dx(["docker", "info"], { must: false })).code !== 0; i += 1) await sleep(1000);
  for (const image of [services, headImage]) await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", image, name]);
}

async function install() {
  out("== install.sh from zero");
  await dx(["sh", "-c", "mkdir -p /root/proof /root/secrets && chmod 777 /root/proof"]);
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`]);
  await dx(["sh", "-c", "cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n` });
  await dx(["sh", "-c", "cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n` });
  await dx(["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", "vera", "--domain", "proof.example.test", "--ingress", "none", "--features", "standard",
    "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key", "--admin-email", ADMIN, "--admin-password-file", "/root/secrets/admin-password", "--browser-host", "example.com", "--yes"]);
}

/** The databases' own answers as files under /root/proof/dumps, then every line of the installation, its volumes and those files that names one of the needles. */
async function search(needles, label) {
  await dx(["sh", "-c", "rm -rf /root/proof/dumps && mkdir -p /root/proof/dumps"]);
  const save = (file, text) => dx(["sh", "-c", `cat > /root/proof/dumps/${file}`], { input: text });
  await save("database.jsonl", (await head("dump")).stdout);
  await save("memory.jsonl", (await inService("vera-memory-gate", MEMORY_DUMP)).stdout);
  const volumes = (await dx(["docker", "volume", "ls", "--format", "{{.Name}}"])).stdout.split("\n").filter((v) => v && !/hindsight|mongo|meili/.test(v));
  // The database directories are left out: their answers are what is searched.
  const hidden = ["mongo", "meilisearch"].flatMap((each) => ["--mount", `type=tmpfs,destination=${ROOT}/data/${each}`]);
  const code = readFileSync(join(REPO, "tools/proofs/erase-proof/checks.mjs"), "utf8");
  await dx(["sh", "-c", "cat > /root/proof/checks.mjs"], { input: code });
  await dx(["docker", "run", "--rm", "--user", "0:0", "-v", `${ROOT}:${ROOT}:ro`, "-v", "/root/proof:/proof", ...hidden, ...volumes.flatMap((v) => ["-v", `${v}:/volumes/${v}:ro`]), services,
    "node", "/proof/checks.mjs", ...needles.flatMap((needle) => ["--needle", needle]), "--root", ROOT, "--root", "/proof/dumps", ...(volumes.length > 0 ? ["--root", "/volumes"] : []), "--out", `/proof/${label}.json`]);
  return JSON.parse((await dx(["cat", `/root/proof/${label}.json`])).stdout);
}

const commits = async () =>
  (await inInstall({ env: [], command: ["git", "-c", "safe.directory=*", "-C", `${ROOT}/admin/.config/vera/tenants`, "rev-list", "--all"] })).stdout.split("\n").filter(Boolean);

async function proof() {
  const baseImage = opts["head-image"] ?? defaultBaseImage();
  await host(baseImage);
  await install();

  out("== Ada and Bea: accounts, the tenant file, and their items");
  const emails = ["ada@example.test", "bea@example.test"];
  for (const email of emails) {
    const args = createUserArgs({ container: HEAD, email, name: email.split("@")[0] }).slice(3);
    await dx(["docker", "exec", "-i", HEAD, ...args], { input: `proof-${randomBytes(12).toString("hex")}\n` });
  }
  const sessions = after((await head("mint", { PROOF_EMAILS: [ADMIN, ...emails].join(",") })).stdout, "MINT:", "the head");
  const people = emails.map((email) => ({ name: email.split("@")[0], email, id: sessions[email].userId }));
  const seeded = {};
  const merge = (stores) => Object.assign(seeded, stores);
  merge(after((await inInstall({ env: ["-e", `SEED=${JSON.stringify(people)}`], command: ["node", "--input-type=module", "-"] }, { input: TENANT_SCRIPT })).stdout, "SEEDED:", "the tenant file"));
  await dx(["docker", "restart", "vera-settings", HEAD]);
  for (let i = 0; i < 80 && (await dx(["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3080/health"], { must: false })).code !== 0; i += 1) await sleep(3000);
  const inHead = after((await head("seed", { SEED: JSON.stringify({ people, owner: sessions[ADMIN].userId }) })).stdout, "SEEDED:", "the head");
  merge(inHead.stores);
  for (const person of people) person.projects = inHead.projects[person.name];
  const kinds = { pages: "vera-pages", watch: "vera-watch", code: "vera-code", gates: "vera-escalation", projects: "vera-projects", skills: "vera-skills", workspace: "vera-workspace", artifacts: "vera-artifacts", memory: "vera-memory-gate" };
  const names = { pages: ["pages"], watch: ["watches"], code: ["delegated-work"], gates: ["questions"], projects: ["projects"], skills: ["skills"], workspace: ["files", "sandbox-logs", "scheduled-notices"], artifacts: ["artifacts"], memory: ["memory"] };
  for (const [kind, container] of Object.entries(kinds)) {
    try {
      merge(after((await inService(container, SEED_SCRIPT, { SEED: JSON.stringify({ kind, people }) })).stdout, "SEEDED:", container));
    } catch (error) {
      for (const store of names[kind]) seeded[store] = { unfilled: `${container}: ${error.message.slice(0, 200)}` };
    }
  }
  const filled = Object.values(kinds).filter((container) => container !== "vera-memory-gate");
  await dx(["docker", "restart", ...filled], { must: false });
  seeded.browsers ??= { unfilled: "the proof makes no browser profile" };
  seeded["linked-accounts"] ??= { unfilled: "the proof signs in to no outside account" };
  seeded["usage-alerts"] ??= { unfilled: "the proof raises no usage alert" };

  const [ada] = people;
  const needles = [ada.id, ada.email, "zzada-", "keptada-", "zzbea-"];
  const before = await search(needles, "before");
  const commitsBefore = await commits();

  out("== erasing Ada, the projects service stopped and Settings restarted in the middle");
  await dx(["docker", "stop", "vera-activator"], { must: false });
  await dx(["docker", "stop", "vera-projects"]);
  const ask = async (method, path, email) => after((await head("erase", { SEED: JSON.stringify({ token: sessions[ADMIN].token, method, path, email }) })).stdout, "ANSWER:", "the head");
  const asked = await ask("POST", "/api/tenant/people/erase", ada.email);
  if (asked.status !== 200) throw new Error(`the erasure was refused: ${asked.status} ${JSON.stringify(asked.body)}`);
  const ref = asked.body.erasure.ref;
  const first = asked.body.erasure;
  const interrupted = first.state !== "done" && first.stores.some((s) => s.id === "projects" && s.state === "failed");
  out(`first answer: ${first.state}; ${first.stores.filter((s) => s.state === "failed").map((s) => `${s.id} failed (${s.detail})`).join(", ")}`);
  await dx(["docker", "restart", "vera-settings"]);
  await dx(["docker", "start", "vera-projects", "vera-activator"], { must: false });
  let record = first;
  for (let i = 0; i < 40 && record.state !== "done"; i += 1) {
    await sleep(15_000);
    const answer = await ask("POST", `/api/tenant/people/erasures/${ref}/retry`).catch(() => null);
    if (answer?.body?.erasure) record = answer.body.erasure;
    out(`retry ${i + 1}: ${record.state}`);
  }
  // The routine notifier drops a gone account's state on its next round.
  await sleep(90_000);

  const afterwards = await search(needles, "after");
  const commitsAfter = new Set(await commits());
  const verdict = judge({ stores: STORES, seeded, before, after: afterwards, record: record.stores, ids: [ada.id, ada.email], lostCommits: commitsBefore.filter((c) => !commitsAfter.has(c)) });
  if (!interrupted) verdict.failures.push("the stopped service did not make the erasure wait, so finishing after an interruption is not proven");
  if (record.state !== "done") verdict.failures.push(`the erasure did not finish: ${record.stores.filter((s) => !["done", "nothing", "kept"].includes(s.state)).map((s) => `${s.id} ${s.state} (${s.detail ?? ""})`).join(", ")}`);
  if (before.every((hit) => !hit.text.includes(gone("chats")))) verdict.failures.push("the search found nothing before the erasure: it proves nothing after it");
  out("== per store");
  for (const line of verdict.lines) out(line);
  return verdict.failures;
}

let failures;
try {
  failures = await proof();
} catch (error) {
  failures = [error.message];
} finally {
  if (opts.keep) out(`--keep: remove the host with docker rm -fv ${name}`);
  else {
    await docker(["rm", "-fv", name], { must: false });
    await docker(["image", "rm", "-f", services, headImage], { must: false });
  }
}
out(failures.length === 0 ? "erase proof: passed" : `erase proof: FAILED (${failures.length})\n  ${failures.join("\n  ")}`);
log?.end();
process.exitCode = failures.length === 0 ? 0 : 1;
