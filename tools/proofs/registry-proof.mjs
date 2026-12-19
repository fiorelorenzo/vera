#!/usr/bin/env node
// The install from a private registry and nothing else. `docker:dind` that starts empty, `install.sh --registry <prefix> --release <version>` run in it with the login a person
// gives it (`VERA_REGISTRY_USER`, `VERA_REGISTRY_TOKEN`), and then what a person does with the result: doctor, a sign-in as the administrator and a chat turn answered by the
// model double. Nothing of this checkout's product is built or loaded into the host: the head's base image, the services and the browser are pulled from the registry
// by the digests the release names, and the proof fails when any of them is on the host by another way.
//
//   deploy/install/registry-proof.sh --registry ghcr.io/<owner> --release <version> [options]        (takes the box's DinD lock, then runs this)
//
// The release has to be published already (`.github/workflows/release.yml`, or `node deploy/install/release.mjs publish`). Options:
//   --registry <prefix>  where the release is (default: $VERA_REGISTRY)
//   --release <version>  the release to install
//   --keep               leave the dind running at the end (it is named in the last line)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DIND_IMAGE, digestsOf, needsPull } from "./isolation-image.mjs";
import { imagesFound, leaks, notPulledFromRegistry, registryCredentials, registryHost } from "./registry-proof-checks.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/vera";
const TENANT = "vera";
const DOUBLE_PORT = 4410;
const WATCHDOG_MIN = 60;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l, i) => i > 0 && l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({ options: { registry: { type: "string", default: process.env.VERA_REGISTRY }, release: { type: "string" }, keep: { type: "boolean", default: false }, log: { type: "string" } } });
const runId = randomBytes(4).toString("hex");
const name = `registry-${runId}`;
const started = Date.now();
const logFile = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
let transcript = "";
const stamp = () => {
  const s = Math.round((Date.now() - started) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
function out(line) {
  const text = `[${stamp()}] ${line}`;
  transcript += `${text}\n`;
  process.stdout.write(`${text}\n`);
  logFile?.write(`${text}\n`);
}
const heading = (title) => out(`== ${title}`);
class ProofFailure extends Error {}
const assert = (ok, message) => {
  if (!ok) throw new ProofFailure(message);
};

function run(cmd, args, { input, echo = false, must = false, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const lineOut = (sink) => {
      let pending = "";
      return (chunk) => {
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop();
        for (const line of lines) if (echo && line.trim() !== "") out(`  ${line.slice(0, 400)}`);
        sink(chunk);
      };
    };
    child.stdout.setEncoding("utf8").on("data", lineOut((c) => { stdout += c; }));
    child.stderr.setEncoding("utf8").on("data", lineOut((c) => { stderr += c; }));
    child.on("error", reject);
    child.on("close", (code) => {
      const r = { code: code ?? 1, stdout, stderr };
      if (must && r.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${r.code}: ${(stderr || stdout).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(r);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}
const docker = (args, o) => run("docker", args, o);
/** A command in the dind. `pass` names environment variables of this process that are handed in by name: the value is never on a command line. */
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), ...(o.pass ?? []).flatMap((n) => ["-e", n]), name, ...args], o);
const dxMust = (args, o = {}) => dx(args, { ...o, must: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = { dind: false, stage: [], results: [], dockerGid: "0" };
function stageDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-${label}-`));
  state.stage.push(dir);
  return dir;
}

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name}`);
  else if (state.dind) await docker(["rm", "-fv", name]);
  for (const dir of state.stage) rmSync(dir, { recursive: true, force: true });
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" ? "cleanup: no container, volume or temporary directory of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()}`);
}

// ---- the host ---------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("1. the host: docker:dind with nothing in it");
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  else out(`${DIND_IMAGE} is already here: no pull`);
  await docker(["run", "-d", "--name", name, "--privileged", "--label", "vera-registry-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i++) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await sleep(1000);
    assert(i < 59, "the dind's engine did not answer in 60 s");
  }
  state.dockerGid = (await dxMust(["stat", "-c", "%g", "/var/run/docker.sock"])).stdout.trim();
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", name], { must: true })).stdout);
  assert(!mounts.some((m) => m.Type === "bind"), `the dind has a bind mount: ${JSON.stringify(mounts)}`);
  // An engine that starts empty: the one fact this proof stands on.
  const images = imagesFound((await dxMust(["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"])).stdout);
  assert(images.length === 0, `the host is not empty before the install: ${images.join(", ")}`);
  out(`the dind's engine answers, has no bind mount and holds no image (the socket's group is ${state.dockerGid})`);
}

const load = async (ref) => {
  const t0 = Date.now();
  await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s)`);
};

/** The model double, `@copilotkit/aimock`, on a public Node image (the product's own base, by the digest its Dockerfile pins) so that no image of the release is needed before the install. */
async function startDouble() {
  heading("2. the model double (a public Node image; nothing of the product)");
  const node = readFileSync(join(REPO, "deploy/install/Dockerfile"), "utf8").match(/^ARG NODE_IMAGE=(\S+)/m)?.[1];
  assert(node, "deploy/install/Dockerfile names no NODE_IMAGE");
  const dir = stageDir("double");
  const aimock = realpathSync(join(REPO, "node_modules/@copilotkit/aimock"));
  cpSync(aimock, join(dir, "aimock"), { recursive: true, dereference: true });
  cpSync(join(REPO, "tools/evals/double/serve.mjs"), join(dir, "serve.mjs"));
  cpSync(join(REPO, "tools/proofs/registry-proof/fixtures"), join(dir, "fixtures"), { recursive: true });
  const config = JSON.parse(readFileSync(join(REPO, "tools/proofs/registry-proof/aimock.json"), "utf8"));
  writeFileSync(join(dir, "aimock.json"), JSON.stringify({ ...config, host: "127.0.0.1", port: DOUBLE_PORT }, null, 2));
  writeFileSync(join(dir, "Dockerfile"), `FROM ${node}\nWORKDIR /double\nCOPY . /double\nUSER 1000:1000\nCMD ["node", "/double/serve.mjs", "--port", "${DOUBLE_PORT}", "--aimock", "/double/aimock"]\n`);
  const tarball = await new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-C", dir, "-c", "."], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    tar.stdout.on("data", (c) => chunks.push(c));
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new ProofFailure(`tar exited ${code}`))));
  });
  await new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", name, "docker", "build", "-q", "-t", "registry-double", "-"], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new ProofFailure(`building the model double exited ${code}`))));
    child.stdin.end(tarball);
  });
  await dxMust(["docker", "run", "-d", "--name", "registry-double", "--network", "host", "--init", "registry-double"]);
  for (let i = 0; i < 30; i++) {
    const logs = await dx(["docker", "logs", "registry-double"]);
    if (/model double listening/.test(logs.stdout + logs.stderr)) break;
    await sleep(1000);
    assert(i < 29, "the model double did not start");
  }
  out(`the model double listens at http://127.0.0.1:${DOUBLE_PORT} inside the dind`);
  // What compose.yml pins by tag alone (Mongo, Meilisearch) comes from this machine's store when it has it, so that Docker Hub's rate limit cannot fail a proof about GHCR.
  // None of it is a product image; the registry's are pulled by `install.sh`.
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  for (const ref of [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@")))]) {
    if (ref.startsWith("vera-")) continue;
    if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
  }
}

// ---- the install ------------------------------------------------------------------------------------------------------------------------

const release = { head: "", services: "", browser: "" };

async function install() {
  heading(`3. install.sh --registry ${opts.registry} --release ${opts.release}, with the login a person gives it`);
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  await dxMust(["sh", "-c", "umask 022; mkdir -p /root/secrets"]);
  await dxMust(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n` });
  await dxMust(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `double-${randomBytes(9).toString("hex")}\n` });
  const r = await dx(["sh", "/root/install.sh", "--registry", opts.registry, "--release", opts.release, "--root", ROOT, "--id", TENANT, "--domain", "proof.example.test", "--ingress", "none", "--features", "standard", "--no-memory",
    "--anthropic-base-url", `http://127.0.0.1:${DOUBLE_PORT}`, "--anthropic-api-key-file", "/root/secrets/anthropic-key", "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--yes"],
  { echo: true, pass: ["VERA_REGISTRY_USER", "VERA_REGISTRY_TOKEN"] });
  assert(r.code === 0, `install.sh exited ${r.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

async function readRelease() {
  const labels = JSON.parse((await dxMust(["docker", "image", "inspect", "--format", "{{json .Config.Labels}}", `${opts.registry}/vera-release:${opts.release}`])).stdout);
  for (const kind of Object.keys(release)) release[kind] = labels[`com.vera.release.${kind}`] ?? "";
  out(`release ${labels["com.vera.release.version"]} names:\n${Object.entries(release).map(([k, v]) => `    ${k.padEnd(9)} ${v}`).join("\n")}`);
  assert(labels["com.vera.release.version"] === opts.release, `the image tagged ${opts.release} is release ${labels["com.vera.release.version"]}`);
  for (const [kind, ref] of Object.entries(release)) assert(ref === "" ? kind === "browser" : /@sha256:[0-9a-f]{64}$/.test(ref) && ref.startsWith(`${opts.registry}/`), `the release's ${kind} image is not pinned by digest under ${opts.registry}: ${ref}`);
}

async function assertFromRegistry() {
  await readRelease();
  const refs = Object.values(release).filter(Boolean);
  const held = {};
  for (const ref of refs) {
    const inspected = await dx(["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", ref]);
    held[ref] = inspected.code === 0 ? digestsOf(inspected.stdout.trim()).map((d) => `${ref.split("@")[0]}@${d}`) : [];
  }
  const missing = notPulledFromRegistry(refs, held);
  assert(missing.length === 0, `the engine does not hold these images by the registry's digest: ${missing.join(", ")}`);
  out(`the engine holds all ${refs.length} images of the release by the digests the registry named, and the host had none before the install`);
}

// ---- what a person does with it ---------------------------------------------------------------------------------------------------------

// `mounts` adds `-v` pairs: the services image ships `src/` but not this checkout's `tools/`, so a proof step written under `tools/` is copied into the host and mounted.
const inInstall = (command, { mounts = [], ...o } = {}) => dx(["docker", "run", "--rm", "--network", "host", "--user", "1000:1000", "--group-add", state.dockerGid, "-v", `${ROOT}:${ROOT}`, "-v", "/var/run/docker.sock:/var/run/docker.sock",
  ...mounts.flatMap((m) => ["-v", m]),
  "-e", `HOME=${ROOT}/admin`, "-e", `VERA_SVC_HOME=${ROOT}/home`, "-e", `VERA_ROOT=${ROOT}`, "-e", `VERA_REPO_ROOT=${ROOT}/product`, release.services, ...command], { echo: true, ...o });

async function check(label, fn) {
  const t0 = Date.now();
  heading(label);
  try {
    await fn();
    state.results.push({ label, ok: true, seconds: Math.round((Date.now() - t0) / 1000) });
    out(`PASS ${label}`);
  } catch (e) {
    state.results.push({ label, ok: false, seconds: Math.round((Date.now() - t0) / 1000), why: e.message });
    throw e;
  }
}

async function main() {
  assert(opts.release, "--release <version> is required");
  assert(opts.registry, "--registry <prefix> (or VERA_REGISTRY) is required");
  opts.registry = registryHost(opts.registry);
  const credentials = registryCredentials(process.env);
  out(`registry proof ${runId}: release ${opts.release} from ${opts.registry}, as ${credentials.user}`);
  await startDind();
  await startDouble();
  await install();
  await check("every image of the release is on the host because the registry gave it", assertFromRegistry);
  await check("the installation says it runs the release", async () => {
    const r = await dx(["sh", "/root/install.sh", "--root", ROOT, "version"], { echo: true });
    assert(r.code === 0 && new RegExp(`Running ${opts.release.replaceAll(".", "\\.")}`).test(r.stdout), `version does not say it runs ${opts.release}`);
  });
  await check("doctor --compose", async () => {
    const r = await inInstall(["node", "src/cli/bin/veractl.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`]);
    assert(r.code === 0, `doctor --compose exited ${r.code}`);
  });
  await check("the administrator signs in and a chat turn is answered by the model double", async () => {
    await docker(["cp", join(REPO, "tools/proofs"), `${name}:/root/proofs`], { must: true });
    const r = await inInstall(["node", "tools/proofs/registry-proof/chat-step.mjs", "--root", ROOT, "--tenant", TENANT], { mounts: ["/root/proofs:/opt/vera/tools/proofs:ro"] });
    assert(r.code === 0, "the chat step failed");
  });
  assert(!leaks(transcript, credentials.token), "the registry token is in this proof's own log");
  out("the registry token is not in this log");
}

let failure = null;
let cleaning = false;
const watchdog = setTimeout(() => void finish(new ProofFailure(`cut off after ${WATCHDOG_MIN} minutes`)), WATCHDOG_MIN * 60_000);
async function diagnostics() {
  if (!state.dind) return;
  heading("diagnostics");
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  const bad = ps.stdout.split("\n").filter((l) => /unhealthy|Exited|Restarting/.test(l)).map((l) => l.split("\t")[0]);
  for (const container of bad.slice(0, 6)) {
    const logs = await dx(["docker", "logs", "--tail", "25", container]);
    out(`--- ${container}\n${(logs.stdout + logs.stderr).trim()}`);
  }
}
async function finish(error) {
  if (cleaning) return;
  cleaning = true;
  clearTimeout(watchdog);
  failure = error;
  if (error) out(`FAILED: ${error.message}`);
  try {
    if (error) await diagnostics();
  } finally {
    await cleanup().catch((e) => out(`cleanup failed: ${e.message}`));
  }
  heading("result");
  for (const r of state.results) out(`${r.ok ? "PASS" : "FAIL"} ${r.label} (${r.seconds} s)${r.why ? `: ${r.why}` : ""}`);
  out(failure ? "REGISTRY PROOF FAILED" : `REGISTRY PROOF PASSED in ${Math.round((Date.now() - started) / 60000)} minutes`);
  logFile?.end();
  process.exit(failure ? 1 : 0);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
