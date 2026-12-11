#!/usr/bin/env node
// LOR-779: the update, in a host that is nothing of this machine. `docker:dind` with a registry inside it; three releases published to that registry; an installation made from the
// first by `install.sh --release`; then
//
//   1  `install.sh version --check` says what runs and that a newer release exists
//   2  an update to the second release, started from the Settings service as the head makes the call, while
//        - a request loop hits the head's door every 100 ms and must see no refused or failed request,
//        - a chat answer that takes minutes is being streamed and must reach its end, whichever head it was started on,
//        - a coding agent (a stub that works for minutes) is running and must finish,
//      and afterwards every container runs the second release's images, the conversation that was there is there, and the agent service was replaced only after the agent ended
//   3  an update to a third release that is broken on purpose (one service of it never stays up): `doctor` fails, the installation goes back to the second release by itself,
//      the loop saw no error, and the data is as it was
//   4  `install.sh rollback`: back to the first release, the loop sees no error
//
//   deploy/install/update-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// Options:
//   --legacy             first make the installation look like one made before the door existed (the head answers on 3080 itself), so that the update is the first one:
//                        the one gap an update has (the head stopped to give up its port) is measured, and must be short and in one piece
//   --head-image <ref>   the head's base image on this machine (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --keep               leave the dind running at the end (it is named in the last line)
//   --only <steps>       comma-separated: version,update,broken,rollback (default all; each needs the ones before it)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/assistant";
const TENANT = "assistant";
const REGISTRY = "127.0.0.1:5000/assistant";
const DOUBLE_PORT = 4410;
const VERSIONS = { first: "0.1.0", second: "0.1.1", broken: "0.1.2" };
const ALL_STEPS = ["version", "update", "broken", "rollback"];
const WATCHDOG_MIN = 100;
/** How long the stub agent works: longer than the update takes to reach the agent service, so the update has to wait for it. */
const AGENT_WORK_SECONDS = 1200;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l, i) => i > 0 && l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({ options: { "head-image": { type: "string" }, keep: { type: "boolean", default: false }, legacy: { type: "boolean", default: false }, only: { type: "string" }, log: { type: "string" } } });
const runId = randomBytes(4).toString("hex");
const name = `update-${runId}`;
const steps = opts.only ? opts.only.split(",").map((s) => s.trim()) : ALL_STEPS;
for (const s of steps) if (!ALL_STEPS.includes(s)) throw new Error(`--only: unknown step ${s} (have ${ALL_STEPS.join(", ")})`);
const started = Date.now();
const logFile = opts.log ? createWriteStream(opts.log, { flags: "w" }) : null;
const stamp = () => {
  const s = Math.round((Date.now() - started) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
function out(line) {
  const text = `[${stamp()}] ${line}`;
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
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);
const dxMust = (args, o = {}) => dx(args, { ...o, must: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const state = { dind: false, built: [], stage: [], results: [], dockerGid: "0", conversationId: null };
function stageDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-${label}-`));
  state.stage.push(dir);
  return dir;
}

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name}`);
  else if (state.dind) await docker(["rm", "-fv", name]);
  for (const image of state.built) await docker(["image", "rm", "-f", image]);
  for (const dir of state.stage) rmSync(dir, { recursive: true, force: true });
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" ? "cleanup: no container, volume, image or temporary directory of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()}`);
}

// ---- images: three releases of the product, from this checkout --------------------------------------------------------------------------

const base = { services: `assistant-services:${name}-base`, worker: `assistant-worker:${name}-base`, tools: `assistant-services:${name}-tools` };
const local = (kind, version) => `assistant-${kind}-proof:${name}-${version}`;

const STUB_DOCKERFILE = (from, agentScript) => `FROM ${from}
USER root
COPY --chmod=0644 fake-omp.fixture.mjs /opt/proof-stub-agent.mjs
COPY --chmod=0644 stub-launcher.js /opt/proof-stub-launcher.js
RUN cp /opt/proof-stub-launcher.js /usr/local/bin/omp && chmod 755 /usr/local/bin/omp && echo "stub agent in place of /usr/local/bin/omp"
ENV FAKE_AGENT='${agentScript}'
USER 1000:1000
`;

async function buildImages(headBase) {
  heading("1. images: the product from this checkout, and three releases of it");
  state.built.push(base.services, base.worker, base.tools);
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", base.services, "."], { cwd: REPO, must: true });
  out(`built ${base.services}`);
  await docker(["tag", base.services, base.tools]);
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "worker", "-t", `${base.worker}-raw`, "."], { cwd: REPO, must: true });
  state.built.push(`${base.worker}-raw`);
  // The coding agent is a stub that works for AGENT_WORK_SECONDS and says so every half minute: a run that is still going when the update gets to the agent service.
  const script = JSON.stringify({ scripts: [[{ msg: "working" }, ...Array.from({ length: AGENT_WORK_SECONDS / 30 }, () => [{ sleep: 30000 }, { msg: "still working" }]).flat(), { msg: "done" }]] });
  const ctx = stageDir("stub");
  cpSync(join(REPO, "packages/omp-rpc/fake-omp.fixture.mjs"), join(ctx, "fake-omp.fixture.mjs"));
  writeFileSync(join(ctx, "stub-launcher.js"), '#!/usr/bin/env node\nimport("/opt/proof-stub-agent.mjs");\n');
  writeFileSync(join(ctx, "Dockerfile"), STUB_DOCKERFILE(`${base.worker}-raw`, script));
  await docker(["build", "-t", base.worker, ctx], { must: true });
  out(`built ${base.worker} (a stub agent that works for ${AGENT_WORK_SECONDS} s)`);
  // One tiny layer per release: a label, so each release has images of its own and a running container says which release it is from. The third's `routine-notify` (a service the sync does not ask for tools) never stays up.
  const broken = stageDir("broken");
  writeFileSync(join(broken, "routine-notify.mjs"), 'console.error("the routine-notify service of this release is broken on purpose (the update proof)");\nprocess.exit(1);\n');
  for (const [key, version] of Object.entries(VERSIONS)) {
    const label = `LABEL com.assistant.proof.release="${version}"`;
    for (const [kind, from] of [["services", base.services], ["worker", base.worker], ["head", headBase]]) {
      const ref = local(kind, version);
      state.built.push(ref);
      let dockerfile = `FROM ${from}\n${label}\n`;
      let context = "-";
      if (key === "broken" && kind === "services") {
        dockerfile = `FROM ${from}\nUSER root\nCOPY routine-notify.mjs /opt/assistant/packages/routine-notify/server.mjs\nUSER 1000:1000\n${label}\n`;
        writeFileSync(join(broken, "Dockerfile"), dockerfile);
        context = broken;
        await docker(["build", "-t", ref, context], { must: true });
      } else await docker(["build", "-t", ref, context], { input: dockerfile, must: true });
    }
    out(`built the images of release ${version}`);
  }
}

// ---- the dind ------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("2. the host: docker:dind, with a registry inside it");
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  await docker(["run", "-d", "--name", name, "--privileged", "--label", "assistant-update-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i++) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await sleep(1000);
    assert(i < 59, "the dind's engine did not answer in 60 s");
  }
  state.dockerGid = (await dxMust(["stat", "-c", "%g", "/var/run/docker.sock"])).stdout.trim();
  out(`the dind's engine answers; its socket's group is ${state.dockerGid}`);
}

const load = async (...refs) => {
  const t0 = Date.now();
  await run("sh", ["-c", `docker save "$@" | docker exec -i ${name} docker load`, "sh", ...refs], { must: true });
  out(`loaded ${refs.join(" ")} (${Math.round((Date.now() - t0) / 1000)} s)`);
};

async function loadImages(headBase) {
  heading("3. the images the host does not pull from the internet, the registry and the model double");
  const refs = [base.tools];
  for (const version of Object.values(VERSIONS)) for (const kind of ["services", "worker", "head"]) refs.push(local(kind, version));
  await load(...refs);
  // What compose.yml pins by tag alone, from this machine's store when it has them; the rest (the registry, the proxy by digest) the dind pulls.
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  for (const ref of [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@")))]) {
    if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
  }
  if ((await docker(["image", "inspect", "registry:2"])).code === 0) await load("registry:2");
  await dxMust(["docker", "run", "-d", "--name", "registry", "--restart", "always", "-p", "127.0.0.1:5000:5000", "registry:2"]);
  for (let i = 0; i < 30; i++) {
    if ((await dx(["wget", "-qO-", "http://127.0.0.1:5000/v2/"])).code === 0) break;
    await sleep(1000);
    assert(i < 29, "the registry did not answer");
  }
  out("the registry answers inside the dind at 127.0.0.1:5000");
  void headBase;
  await startDouble();
}

async function startDouble() {
  const dir = stageDir("double");
  const aimock = realpathSync(join(REPO, "node_modules/@copilotkit/aimock"));
  cpSync(aimock, join(dir, "aimock"), { recursive: true, dereference: true });
  cpSync(join(REPO, "packages/evals/double/serve.mjs"), join(dir, "serve.mjs"));
  cpSync(join(REPO, "packages/install/update-proof/fixtures"), join(dir, "fixtures"), { recursive: true });
  const config = JSON.parse(readFileSync(join(REPO, "packages/install/update-proof/aimock.json"), "utf8"));
  writeFileSync(join(dir, "aimock.json"), JSON.stringify({ ...config, host: "127.0.0.1", port: DOUBLE_PORT }, null, 2));
  writeFileSync(join(dir, "Dockerfile"), `FROM ${base.tools}\nUSER root\nWORKDIR /double\nCOPY . /double\nUSER 1000:1000\nCMD ["node", "/double/serve.mjs", "--port", "${DOUBLE_PORT}", "--aimock", "/double/aimock"]\n`);
  const tarball = await new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-C", dir, "-c", "."], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    tar.stdout.on("data", (c) => chunks.push(c));
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new ProofFailure(`tar exited ${code}`))));
  });
  await new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", name, "docker", "build", "-q", "-t", "update-double", "-"], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new ProofFailure(`building the model double exited ${code}`))));
    child.stdin.end(tarball);
  });
  await dxMust(["docker", "run", "-d", "--name", "update-double", "--network", "host", "--init", "update-double"]);
  for (let i = 0; i < 30; i++) {
    const logs = await dx(["docker", "logs", "update-double"]);
    if (/model double listening/.test(logs.stdout + logs.stderr)) break;
    await sleep(1000);
    assert(i < 29, "the model double did not start");
  }
  out(`the model double listens at http://127.0.0.1:${DOUBLE_PORT} inside the dind`);
}

// ---- releases --------------------------------------------------------------------------------------------------------------------------

/** Publishes a release from inside the dind, with the product's own script, and then removes every local name of its images, so that what runs is what the registry gave. */
async function publish(version) {
  const r = await dx(["docker", "run", "--rm", "--network", "host", "-v", "/var/run/docker.sock:/var/run/docker.sock", "--user", `0:${state.dockerGid}`, base.tools, "node", "deploy/install/release.mjs", "publish", "--registry", REGISTRY, "--version", version,
    "--head", local("head", version), "--services", local("services", version), "--worker", local("worker", version)], { echo: true });
  assert(r.code === 0, `publishing ${version} exited ${r.code}`);
  for (const kind of ["services", "worker", "head"]) {
    await dx(["docker", "rmi", local(kind, version), `${REGISTRY}/${{ services: "assistant-services", worker: "assistant-worker", head: "librechat" }[kind]}:${version}`]);
  }
  out(`published release ${version}; no image of it is left in the dind: what runs will be pulled from the registry by digest`);
}

// ---- the installation ------------------------------------------------------------------------------------------------------------

const asInstaller = (extra = []) => ["docker", "run", "--rm", ...extra, "--network", "host", "--user", "1000:1000", "--group-add", state.dockerGid, "-v", `${ROOT}:${ROOT}`, "-v", "/var/run/docker.sock:/var/run/docker.sock",
  "-e", `HOME=${ROOT}/admin`, "-e", `ASSISTANT_SVC_HOME=${ROOT}/home`, "-e", `ASSISTANT_ROOT=${ROOT}`, "-e", `ASSISTANT_REPO_ROOT=${ROOT}/product`];
const steps_ = (step, extra = [], o = {}) => dx([...asInstaller(), base.tools, "node", "packages/install/update-steps.mjs", step, "--root", ROOT, "--tenant", TENANT, ...extra], { echo: true, ...o });
const resultOf = (r) => {
  const line = r.stdout.split("\n").reverse().find((l) => l.startsWith("RESULT "));
  assert(line, `the step printed no RESULT: ${(r.stderr || r.stdout).trim().split("\n").slice(-4).join(" | ")}`);
  return JSON.parse(line.slice(7));
};

async function installFirst(headBase) {
  heading(`4. install.sh --release ${VERSIONS.first}, from the registry`);
  void headBase;
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  await dxMust(["sh", "-c", "umask 022; mkdir -p /root/secrets"]);
  await dxMust(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n` });
  await dxMust(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `double-${randomBytes(9).toString("hex")}\n` });
  const args = ["sh", "/root/install.sh", "--registry", REGISTRY, "--release", VERSIONS.first, "--root", ROOT, "--id", TENANT, "--domain", "proof.example.test", "--ingress", "none", "--features", "standard", "--no-memory",
    "--anthropic-base-url", `http://127.0.0.1:${DOUBLE_PORT}`, "--anthropic-api-key-file", "/root/secrets/anthropic-key", "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--yes"];
  const r = await dx(args, { echo: true });
  assert(r.code === 0, `install.sh exited ${r.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

const installSh = (args, o = {}) => dx(["sh", "/root/install.sh", "--root", ROOT, ...args], { echo: true, ...o });
const containerLabel = async (container) => (await dxMust(["docker", "inspect", "--format", '{{index .Config.Labels "com.assistant.proof.release"}}', container])).stdout.trim();
const releaseFile = async () => JSON.parse((await dxMust(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/release.json`])).stdout);

/** Every container that runs from one of the release's images carries that release's label; the head's container too. */
async function assertRuns(version) {
  const names = (await dxMust(["docker", "ps", "--format", "{{.Names}}"])).stdout.split("\n").filter((n) => n.startsWith("assistant-") && !["assistant-head-switch", "assistant-mongo", "assistant-meilisearch"].includes(n));
  const seen = {};
  for (const n of names) seen[n] = await containerLabel(n);
  const wrong = Object.entries(seen).filter(([, v]) => v !== version);
  out(`containers: ${Object.entries(seen).map(([n, v]) => `${n.replace("assistant-", "")}=${v || "-"}`).join(" ")}`);
  assert(wrong.length === 0, `these containers do not run release ${version}: ${wrong.map(([n, v]) => `${n} (${v || "none"})`).join(", ")}`);
  const record = await releaseFile();
  assert(record.version === version, `release.json says ${record.version}, not ${version}`);
  assert(!record.pending, `release.json says ${record.pending} is still to be replaced`);
}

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

/** A request loop in a container of its own until `stopLoop`. */
async function startLoop(tag) {
  await dxMust([...asInstaller(["-d", "--name", `loop-${tag}`]).filter((a) => a !== "--rm"), base.tools, "node", "packages/install/update-steps.mjs", "loop", "--root", ROOT, "--tenant", TENANT]);
}
async function stopLoop(tag) {
  await dx(["docker", "stop", "-t", "30", `loop-${tag}`]);
  const logs = await dxMust(["docker", "logs", `loop-${tag}`]);
  await dx(["docker", "rm", "-f", `loop-${tag}`]);
  const stats = resultOf(logs);
  out(`the loop made ${stats.requests} requests in ${Math.round((stats.endedAt - stats.startedAt) / 1000)} s: ${stats.errors} failed, the slowest took ${stats.slowest} ms${stats.firstErrors.length ? ` (${stats.firstErrors.join("; ")})` : ""}`);
  return stats;
}

async function detached(tag, args) {
  await dxMust([...asInstaller(["-d", "--name", tag]).filter((a) => a !== "--rm"), base.tools, "node", "packages/install/update-steps.mjs", ...args, "--root", ROOT, "--tenant", TENANT]);
}
async function finished(tag, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = (await dx(["docker", "inspect", "--format", "{{.State.Status}} {{.State.ExitCode}}", tag])).stdout.trim();
    if (s.startsWith("exited")) {
      const logs = await dxMust(["docker", "logs", tag]);
      await dx(["docker", "rm", "-f", tag]);
      assert(s.endsWith(" 0"), `${tag} exited ${s}: ${(logs.stderr || logs.stdout).trim().split("\n").slice(-4).join(" | ")}`);
      return { logs, result: resultOf(logs) };
    }
    assert(Date.now() < deadline, `${tag} did not finish in ${Math.round(timeoutMs / 1000)} s`);
    await sleep(3000);
  }
}
const logsOf = async (tag) => (await dx(["docker", "logs", tag])).stdout;

// ---- the steps -------------------------------------------------------------------------------------------------------------------------

async function stepVersion() {
  await publish(VERSIONS.second);
  const r = await installSh(["version", "--check"]);
  assert(r.code === 0, "version --check failed");
  assert(new RegExp(`Running ${VERSIONS.first}`).test(r.stdout), "version does not say it runs the first release");
  assert(new RegExp(`${VERSIONS.second} is available`).test(r.stdout), "version does not say the second release is available");
  const json = JSON.parse((await installSh(["version", "--check", "--json"])).stdout.split("\n").filter((l) => !/^\[/.test(l)).join("\n"));
  assert(json.newer === true && json.newest === VERSIONS.second, "version --json does not say a newer release exists");
  await assertRuns(VERSIONS.first);
  const base0 = resultOf(await steps_("baseline"));
  state.conversationId = base0.conversationId;
  state.messages = base0.messages;
  const viaSettings = resultOf(await steps_("settings", ["check"]));
  assert(viaSettings.status === 200 && viaSettings.body.newer === true && viaSettings.body.running.version === VERSIONS.first, `Settings does not show the newer release: ${JSON.stringify(viaSettings.body).slice(0, 300)}`);
  out(`Settings shows ${viaSettings.body.running.version} running and ${viaSettings.body.newest.version} available`);
}

/** The installation as one made before the door was: the head listens on 3080 itself and nothing is in front of it. */
async function legacyLayout() {
  heading("the installation made to look like one from before the door");
  const state = `${ROOT}/admin/.local/state/assistant/${TENANT}`;
  const script = `set -e; cd ${state}; sed -i -e '/^ASSISTANT_HEAD_PORT=/d' -e '/^ASSISTANT_HEAD_NEXT_PORT=/d' -e 's/head-switch,//' -e 's/,head-switch$//' compose.env; docker rm -f assistant-head-switch; docker compose -f ${ROOT}/product/deploy/compose/compose.yml --project-directory . --env-file compose.env up -d --no-deps api`;
  const r = await dx([...asInstaller(), base.tools, "sh", "-c", script], { echo: true });
  assert(r.code === 0, `the legacy layout was not made: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" | ")}`);
  for (let i = 0; i < 90; i++) {
    if ((await dx(["wget", "-qO-", "http://127.0.0.1:3080/health"])).code === 0) break;
    await sleep(2000);
    assert(i < 89, "the head does not answer on 3080 itself");
  }
  const door = await dx(["docker", "ps", "--filter", "name=assistant-head-switch", "--format", "{{.Names}}"]);
  assert(door.stdout.trim() === "", "the door is still there");
  out("the head answers on 3080 by itself, as it did before the door");
}

/** What the loop saw, said in words: no failed request, or (the first update of an older installation) one short gap. */
function judgeLoop(loop, { gapAllowed }) {
  assert(loop.requests > 1000, `the loop made only ${loop.requests} requests`);
  if (!gapAllowed) {
    assert(loop.errors === 0, `the loop saw ${loop.errors} failed requests: ${loop.firstErrors.join("; ")}`);
    return;
  }
  const times = loop.errorTimes;
  const span = times.length ? times[times.length - 1] - times[0] : 0;
  out(`the one gap: ${loop.errors} failed requests over ${(span / 1000).toFixed(1)} s`);
  assert(loop.errors <= 200 && span <= 15_000, `the gap of the first update is not one short gap: ${loop.errors} failed requests over ${span} ms (${loop.firstErrors.join("; ")})`);
}

async function stepUpdate() {
  if (opts.legacy) await legacyLayout();
  await startLoop("a");
  await detached("task", ["task-start"]);
  const task = (await finished("task", 600_000)).result;
  out(`the stub agent's assignment ${task.identifier} is running`);
  const runs = await dx(["sh", "-c", `cat ${ROOT}/home/.local/state/agent-pickup/runs/*.json | head -c 1500; echo; docker ps --format '{{.Names}} {{.Image}}' | grep -v "assistant-" `]);
  out(`its record and the containers that are not the installation's:\n${runs.stdout}`);
  await detached("driver", ["settings", "update", "--to", VERSIONS.second]);
  // The slow chat answer starts once the services are being replaced: it is in flight when the door moves. Not on an installation with no door: there the head that
  // answers stops to give up its port, which ends an answer it is streaming, and that is the one gap of the first update (docs/install.md, "Updating"), not a failure to prove.
  let streamStarted = false;
  const deadline = Date.now() + 40 * 60_000;
  for (;;) {
    const logs = await logsOf("driver");
    const updateLog = (await dx(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/update.log`])).stdout;
    if (!streamStarted && !opts.legacy && /replacing the services/.test(updateLog)) {
      await detached("stream", ["stream"]);
      streamStarted = true;
      out("the slow chat answer has started");
    }
    const status = (await dx(["docker", "inspect", "--format", "{{.State.Status}}", "driver"])).stdout.trim();
    if (status === "exited") break;
    assert(Date.now() < deadline, "the update did not end in 40 minutes");
    await sleep(4000);
  }
  const driver = await finished("driver", 60_000);
  const { seen, final } = driver.result;
  out(`the update ended ${final.outcome}${final.message ? ` (${final.message})` : ""}`);
  assert(streamStarted || opts.legacy, "the update never reached the services step the slow answer was to start at");
  assert(final.outcome === "done", `the update ended ${final.outcome}: ${final.message}`);
  assert(final.running.version === VERSIONS.second, "Settings does not say the second release runs");
  const stream = opts.legacy ? null : (await finished("stream", 600_000)).result;
  // When the door moved to the next head is in the updater's own log (the status is polled every two seconds and can step over a brief phase).
  const log = (await dxMust(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/update.log`])).stdout;
  const doorLine = log.split("\n").find((l) => /the door (moves to the head on 3082|is put up in front of the head on 3082)/.test(l));
  assert(doorLine, "the updater's log does not say when the door moved to the next head");
  const switching = Date.parse(doorLine.split(" ")[0]);
  if (stream) {
    out(`the slow answer ran ${Math.round((stream.endedAt - stream.startedAt) / 1000)} s (${new Date(stream.startedAt).toISOString()} to ${new Date(stream.endedAt).toISOString()}); the door moved at ${new Date(switching).toISOString()}`);
    assert(stream.complete && stream.chars > 1000, `the slow answer did not reach its end: ${JSON.stringify(stream)}`);
    assert(stream.startedAt < switching && stream.endedAt > switching, "the slow answer was not in flight when the door moved: the proof did not test what it says");
  } else out(`no slow answer on an installation with no door; the door was put up at ${new Date(switching).toISOString()}`);
  const agent = resultOf(await steps_("task-wait", ["--id", task.identifier], { echo: false }));
  out(`the stub agent's assignment ended ${agent.state}`);
  assert(agent.state === "finished" || agent.state === "done" || agent.state === "completed", `the agent's assignment ended ${agent.state}, not finished`);
  const finalLog = (await dxMust(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/update.log`])).stdout;
  assert(/coding agent run\(s\) are working/.test(finalLog), "the update did not wait for the running agent: the proof did not test what it says");
  const loop = await stopLoop("a");
  judgeLoop(loop, { gapAllowed: opts.legacy });
  await assertRuns(VERSIONS.second);
  const convo = resultOf(await steps_("conversation", ["--id", state.conversationId]));
  assert(convo.messages >= state.messages && convo.replyIntact, "the conversation from before the update is not as it was");
  out(`the conversation from before is intact (${convo.messages} messages)`);
}

async function stepBroken() {
  await publish(VERSIONS.broken);
  await startLoop("b");
  const t0 = Date.now();
  const r = await installSh(["update", "--to", VERSIONS.broken, "--drain", "60", "--wait-agents", "60"]);
  out(`install.sh update exited ${r.code} after ${Math.round((Date.now() - t0) / 1000)} s`);
  const loop = await stopLoop("b");
  assert(r.code === 1, `the update of a broken release exited ${r.code}, not 1`);
  assert(/rolled-back/.test(r.stdout + r.stderr), "the update did not say it rolled back");
  assert(loop.errors === 0, `the loop saw ${loop.errors} failed requests while a release failed its check and was taken out: ${loop.firstErrors.join("; ")}`);
  assert(loop.requests > 500, `the loop made only ${loop.requests} requests`);
  await assertRuns(VERSIONS.second);
  const status = JSON.parse((await dxMust(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/status.json`])).stdout);
  assert(status.outcome === "rolled-back" && /doctor/.test(status.message), `status.json says ${status.outcome}: ${status.message}`);
  const names = (await dxMust(["docker", "ps", "-a", "--format", "{{.Names}}"])).stdout;
  assert(!/assistant-librechat-next/.test(names), "the next head's container is still there");
  const convo = resultOf(await steps_("conversation", ["--id", state.conversationId]));
  assert(convo.messages >= state.messages, "the conversation is not as it was after the failed update");
  out(`the broken release was refused by its own check; the installation runs ${VERSIONS.second} again, with its data (${convo.messages} messages)`);
}

async function stepRollback() {
  await startLoop("c");
  const r = await installSh(["rollback", "--drain", "60"]);
  const loop = await stopLoop("c");
  assert(r.code === 0, `rollback exited ${r.code}`);
  assert(loop.errors === 0, `the loop saw ${loop.errors} failed requests during the rollback: ${loop.firstErrors.join("; ")}`);
  await assertRuns(VERSIONS.first);
  const convo = resultOf(await steps_("conversation", ["--id", state.conversationId]));
  assert(convo.messages >= state.messages, "the conversation is not as it was after the rollback");
  const version = await installSh(["version"]);
  assert(new RegExp(`Running ${VERSIONS.first}`).test(version.stdout), "version does not say it runs the first release again");
}

// ---- main ------------------------------------------------------------------------------------------------------------------------------

async function main() {
  const headBase = opts["head-image"] ?? defaultBaseImage(REPO);
  await docker(["image", "inspect", headBase], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headBase} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  out(`update proof ${runId}: head ${headBase}, releases ${Object.values(VERSIONS).join(", ")}, steps ${steps.join(",")}`);
  await buildImages(headBase);
  await startDind();
  await loadImages(headBase);
  await publish(VERSIONS.first);
  await installFirst(headBase);
  const table = { version: ["version, a newer release shown by the CLI and by Settings", stepVersion], update: [`update to ${VERSIONS.second} from Settings: no failed request, a streamed answer and an agent survive`, stepUpdate],
    broken: [`update to ${VERSIONS.broken}, broken on purpose: it fails its check and the installation goes back by itself`, stepBroken], rollback: [`rollback to ${VERSIONS.first}`, stepRollback] };
  for (const s of steps) await check(table[s][0], table[s][1]);
}

let failure = null;
let cleaning = false;
const watchdog = setTimeout(() => void finish(new ProofFailure(`cut off after ${WATCHDOG_MIN} minutes`)), WATCHDOG_MIN * 60_000);
async function diagnostics() {
  if (!state.dind) return;
  heading("diagnostics");
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  const runs = await dx(["sh", "-c", `cd ${ROOT}/home/.local/state/agent-pickup/runs 2>/dev/null && for f in *.json; do echo "--- $f"; head -c 1500 "$f"; done; for f in *.events.jsonl; do echo "--- $f"; tail -n 25 "$f" | cut -c1-300; done`]);
  out(`the coding agent's run records:\n${runs.stdout}`);
  for (const f of ["update.log", "status.json"]) out(`--- ${f}\n${(await dx(["cat", `${ROOT}/admin/.local/state/assistant/${TENANT}/update/${f}`])).stdout.split("\n").slice(-60).join("\n")}`);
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
  out(failure ? "UPDATE PROOF FAILED" : `UPDATE PROOF PASSED in ${Math.round((Date.now() - started) / 60000)} minutes`);
  logFile?.end();
  process.exit(failure ? 1 : 0);
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
