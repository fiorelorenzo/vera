#!/usr/bin/env node
// The agent sync reads a new server's tools without the head being restarted for it, and signs in once per run, proven in a Docker-in-Docker host.
//
//   deploy/install/sync-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// In order: `install.sh` from zero on the compose profile (memory off: no Hindsight), then one hosted Google account added to the tenant file and `install.sh` run again three times within five minutes
// (each has to exit 0, which includes `doctor`, never end in a server with no tools or a refused login, and start the head no more often than the product does on purpose: once after the sync, which
// reads the modelSpecs the sync wrote, and once before it when the tenant file's servers changed, since the head reads `librechat.yaml` only when it starts); then the account's container stopped
// while the head starts, the head's list for it empty twice, and `install.sh` once more (it waits for the container, the sync reinitializes the server's connection and finds its tools, and the head
// is not restarted for the container); then five `veractl apply --class sync --roles` in a row, as Settings runs them (the agent sync and the role sync share one session, and the head's 7 sign-ins
// in 5 minutes are not reached).
//
// What is the product and what is not: everything is the product (the services image built from this checkout, `install.sh`, the head's image, the real Google Workspace image). The doubles:
// the Google OAuth client file is invented (the account never calls Google: `doctor` proves the process answers `tools/list`), the model is nothing (no turn is made).
//
// Options:
//   --head-image <ref>   the head's base image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --tag <tag>          the tag of the product images this run builds (default: sp-<run id>)
//   --runs <n>           how many `install.sh` runs after the server is added (default 3)
//   --keep               leave the dind running at the end (it is named in the last line); remove it with `docker rm -fv <name>`
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { SERVER, startsOf } from "./sync-proof/steps.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/vera";
const TENANT = "vera";
const HEAD = "vera-librechat";
/** The longest a proof may take before it is cut off and cleaned up. */
const WATCHDOG_MIN = 50;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
  const header = lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({ options: { "head-image": { type: "string" }, tag: { type: "string" }, runs: { type: "string", default: "3" }, keep: { type: "boolean", default: false }, log: { type: "string" } } });
const runId = randomBytes(4).toString("hex");
const name = `sproof-${runId}`;
const tag = opts.tag ?? `sp-${runId}`;
const runs = Number(opts.runs);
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
const must = (ok, what) => {
  if (!ok) throw new ProofFailure(what);
};

/** Runs a command, collecting its output; with `echo` every line is also logged as it arrives. Never throws on a non-zero exit unless `must`. */
function run(cmd, args, { input, echo = false, must: mustPass = false, cwd } = {}) {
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
    const onOut = lineOut((c) => { stdout += c; });
    const onErr = lineOut((c) => { stderr += c; });
    child.stdout.setEncoding("utf8").on("data", onOut);
    child.stderr.setEncoding("utf8").on("data", onErr);
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if (mustPass && result.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(stderr || stdout).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const docker = (args, o) => run("docker", args, o);
/** A command inside the dind. */
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);

const state = { network: null, dind: false, built: [], results: [] };

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) {
    out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name}${state.network ? ` && docker network rm ${state.network}` : ""}`);
  } else {
    if (state.dind) await docker(["rm", "-fv", name]);
    if (state.network) await docker(["network", "rm", state.network]);
  }
  for (const image of opts.keep ? [] : state.built) await docker(["image", "rm", "-f", image]);
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" ? "cleanup: no container, network or image of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()}`);
}

const servicesImage = `vera-services:${tag}`;

async function buildImages(headImage) {
  heading("1. the services image, built from this checkout");
  await docker(["image", "inspect", headImage], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headImage} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  state.built.push(servicesImage);
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", servicesImage, "."], { cwd: REPO, must: true });
  out(`built ${servicesImage}`);
}

async function startDind() {
  heading("2. the host: docker:dind with no bind mount, the images streamed in");
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `192.168.${third}.0/24`, "--label", "vera-sync-proof=1"]);
    if (made.code === 0) subnet = `192.168.${third}`;
  }
  must(subnet, "no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "6g", "--network", state.network, "--ip", `${subnet}.2`, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "vera-sync-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i += 1) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    must(i < 59, "the dind's engine did not answer in 60 s");
  }
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", name], { must: true })).stdout);
  must(!mounts.some((m) => m.Type === "bind"), `the dind has a bind mount: ${JSON.stringify(mounts)}`);
  out(`the dind's engine answers; no host mount: ${mounts.map((m) => `${m.Type} ${m.Destination}`).join(", ")}`);
}

/** `docker save <ref> | docker exec -i <dind> docker load`. */
async function load(ref) {
  const t0 = Date.now();
  const r = await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s) ${r.stdout.trim().split("\n").pop()}`);
}

async function loadImages(headImage) {
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  const refs = [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@") && /mongo|meilisearch/.test(r)))];
  for (const ref of [servicesImage, headImage]) await load(ref);
  for (const ref of refs) if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
}

const installArgs = (headImage) => ["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", TENANT,
  "--domain", "proof.example.test", "--ingress", "none", "--features", "minimal", "--no-memory",
  "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key",
  "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--yes"];

let dockerGid = "0";

/** A command in a container of the services image with the installation's root mounted, as `install.sh` starts the installer. */
const inInstall = (command, { echo = true, docker: withDocker = false } = {}) => dx(["docker", "run", "--rm", "--network", "host", "--user", "1000:1000", "--group-add", dockerGid, ...(withDocker ? ["-v", "/var/run/docker.sock:/var/run/docker.sock"] : []), "-v", `${ROOT}:${ROOT}`, "-v", "/root/proof/code:/opt/vera/tools/proofs/sync-proof:ro",
  "-e", `HOME=${ROOT}/admin`, "-e", `VERA_SVC_HOME=${ROOT}/home`, "-e", `VERA_ROOT=${ROOT}`, "-e", `VERA_REPO_ROOT=${ROOT}/product`, servicesImage, ...command], { echo });

const step = (phase) => ["node", "tools/proofs/sync-proof/steps.mjs", phase, "--root", ROOT, "--tenant", TENANT];

async function install(headImage) {
  heading("3. install.sh from zero on the compose profile, then trimmed (no memory)");
  await dx(["mkdir", "-p", "/root/proof/code", "/root/secrets"], { must: true });
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  await docker(["cp", `${join(REPO, "tools/proofs/sync-proof")}/.`, `${name}:/root/proof/code`], { must: true });
  await dx(["chmod", "-R", "a+rX", "/root/proof"], { must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n`, must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n`, must: true });
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  const first = await dx([...installArgs(headImage), "--skip-up"], { echo: true });
  must(first.code === 0, `install.sh --skip-up exited ${first.code}`);
  must((await inInstall(step("trim"))).code === 0, "trimming the tenant failed");
  const second = await dx(installArgs(headImage), { echo: true });
  must(second.code === 0, `install.sh exited ${second.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

const dockerNow = async () => Number((await dx(["date", "+%s"], { must: true })).stdout.trim());
/**
 * How many times the head's container started in the window: a restart and a recreate each start it once. A head roll (the update's own sequence, which `up` uses to restart the head with the door held)
 * also starts `${HEAD}-next` beside it, and the engine's `container=` filter matches names by prefix, so the names are read and the head's own are counted (`startsOf`).
 */
const startsIn = async (since, until, container) => startsOf((await dx(["docker", "events", "--since", String(since), "--until", String(until), "--filter", `container=${container}`, "--filter", "event=start", "--format", "{{.Actor.Attributes.name}}"])).stdout, container);
const headStarts = (since, until) => startsIn(since, until, HEAD);
/** How many sign-ins the head accepted in the window, from its own log. */
const headLogins = async (since) => Number((await dx(["sh", "-c", `docker logs --since ${since} ${HEAD} 2>&1 | grep -c "\\[Login successful\\]"; true`])).stdout.trim() || 0);
const signIns = (text) => (text.match(/the sync signed in to the head/g) ?? []).length;
const countOf = (text, re) => (text.match(re) ?? []).length;

/** Every refusal the sync can end in, in one run's output. */
function assertSynced(label, text) {
  must(!/exposes no tools after/.test(text), `${label}: the sync found a server with no tools`);
  must(!/login failed/.test(text), `${label}: the head refused the sync's login`);
}

async function applyRuns(headImage) {
  heading(`4. ${SERVER} added to the tenant file, then install.sh ${runs} times`);
  must((await inInstall(step("add-server"))).code === 0, "adding the server failed");
  const t0 = Date.now();
  const first = await dockerNow();
  for (let n = 1; n <= runs; n += 1) {
    heading(`install.sh, run ${n} of ${runs}`);
    const since = await dockerNow();
    const ran = Date.now();
    const r = await dx(installArgs(headImage), { echo: true });
    const until = await dockerNow();
    const text = r.stdout + r.stderr;
    const starts = await headStarts(since, until + 1);
    const nextStarts = await startsIn(since, until + 1, `${HEAD}-next`);
    out(`run ${n}: exit ${r.code} after ${Math.round((Date.now() - ran) / 1000)} s; the head started ${starts} time(s) (the next head of a roll, ${nextStarts}); the sync signed in ${signIns(text)} time(s), reused a session ${countOf(text, /the sync reused the head session/g)} time(s); ${countOf(text, /no tools yet, reinitializing/g)} reinitialize(s)`);
    must(r.code === 0, `run ${n}: install.sh exited ${r.code}`);
    assertSynced(`run ${n}`, text);
    must(signIns(text) + countOf(text, /the sync reused the head session/g) === 1, `run ${n}: the sync did not say how it got its session exactly once`);
    // The head restarts once after the sync (it reads the modelSpecs the sync wrote), and once before it when the tenant file's servers changed (it reads `librechat.yaml` only when it starts). Each restart is a roll:
    // the next head starts beside it and the head itself restarts once its streams ended, so the engine sees twice as many starts as restarts.
    const allowed = n === 1 ? 2 : 1;
    must(starts <= allowed, `run ${n}: the head started ${starts} times, ${allowed} at most`);
    state.results.push({ label: `${SERVER} added; install.sh run ${n}`, ok: true });
  }
  out(`${runs} runs took ${Math.round((Date.now() - t0) / 1000)} s in all (five minutes allowed); sign-ins the head accepted over them: ${await headLogins(first)} (the installer's own check of the first admin is one per run)`);
  must(Date.now() - t0 <= 5 * 60_000, `${runs} runs took longer than five minutes`);
}

/**
 * The head that started while a server was not ready, and a catalog read that found it down: the state `up` meets when it recreates the head together with a new container, or
 * when Docker restarts the container of a server. `install.sh` must end 0 with the head not restarted before its sync (nothing but the one restart that reads the modelSpecs).
 */
async function lateServer(headImage) {
  heading(`5. ${SERVER}'s container stopped while the head starts, then install.sh`);
  await dx(["docker", "stop", "vera-gws-accounts"], { must: true });
  await dx(["docker", "restart", HEAD], { must: true });
  for (let i = 0; ; i += 1) {
    if ((await dx(["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:3080/health"])).code === 0) break;
    must(i < 60, "the head did not answer after its restart");
    await new Promise((r) => setTimeout(r, 3000));
  }
  await new Promise((r) => setTimeout(r, 8000));
  const startedAt = (await dx(["docker", "inspect", "-f", "{{.State.StartedAt}}", HEAD], { must: true })).stdout.trim();
  must((await inInstall([...step("record-head"), "--started-at", startedAt])).code === 0, "recording the head's start failed");
  const asked = await inInstall([...step("ask-tools"), "--times", "2", "--every-ms", "5000"], { echo: false });
  out(`the head's list for ${SERVER} while its container is down, twice: ${asked.stdout.split("\n").filter((l) => l.startsWith("tools:")).join(", ")}`);
  must((asked.stdout.match(/tools: 0/g) ?? []).length === 2, "the head listed tools for a server whose container is stopped");
  const since = await dockerNow();
  const r = await dx(installArgs(headImage), { echo: true });
  const until = await dockerNow();
  const text = r.stdout + r.stderr;
  const starts = await headStarts(since, until + 1);
  out(`install.sh: exit ${r.code}; the head started ${starts} time(s); ${countOf(text, /no tools yet, reinitializing/g)} reinitialize(s); waited for its container: ${/waiting for gws-accounts to be ready/.test(text)}`);
  must(r.code === 0, `install.sh exited ${r.code}`);
  assertSynced("the late server", text);
  must(/waiting for gws-accounts to be ready/.test(text), "install.sh did not have to wait for the server's container: the proof did not make the state it is about");
  must(/no tools yet, reinitializing/.test(text), "the sync read the server's tools without reinitializing it: the proof did not make the state it is about");
  must(!/restarting it before the sync/.test(text), "the head was restarted before the sync");
  must(starts === 1, `the head started ${starts} times, once expected (the restart after the sync)`);
  state.results.push({ label: `${SERVER}'s container late; install.sh`, ok: true });
}

/** `veractl apply --class sync --roles`, back to back: what Settings runs for a change to agents or roles. Each used to sign in twice (the agent sync and the role sync). */
async function applies() {
  const n = 5;
  heading(`6. ${n} applies from Settings in a row (the agent sync and the role sync each)`);
  const since = await dockerNow();
  for (let i = 1; i <= n; i += 1) {
    const ran = Date.now();
    const r = await inInstall(["node", "src/cli/bin/veractl.mjs", "apply", "--tenant", TENANT, "--class", "sync", "--roles", "--skip-doctor", "--compose", `${ROOT}/product/deploy/compose/compose.yml`], { echo: false, docker: true });
    const text = r.stdout + r.stderr;
    out(`apply ${i}: exit ${r.code} after ${Math.round((Date.now() - ran) / 1000)} s; sign-ins ${signIns(text)}, reused ${countOf(text, /the sync reused the head session/g)}`);
    must(r.code === 0, `apply ${i} exited ${r.code}: ${text.trim().split("\n").slice(-3).join(" | ")}`);
    assertSynced(`apply ${i}`, text);
  }
  const logins = await headLogins(since);
  out(`sign-ins the head accepted over the ${n} applies: ${logins} (its limit is 7 in 5 minutes; two per apply was ten)`);
  must(logins <= 2, `the applies signed in ${logins} times`);
  state.results.push({ label: `${n} applies in a row`, ok: true });
}

async function diagnostics() {
  heading("diagnostics");
  if (!state.dind) return;
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  for (const c of [HEAD, "vera-gws-accounts"]) {
    const logs = await dx(["docker", "logs", "--tail", "40", c]);
    out(`--- ${c}\n${(logs.stdout + logs.stderr).trim().split("\n").map((l) => l.slice(0, 300)).join("\n")}`);
  }
}

async function main() {
  const headImage = opts["head-image"] ?? defaultBaseImage(REPO);
  out(`sync proof ${runId}: head ${headImage}, product ${tag}, ${runs} runs`);
  await buildImages(headImage);
  await startDind();
  heading("2b. the images");
  await loadImages(headImage);
  await install(headImage);
  await applyRuns(headImage);
  await lateServer(headImage);
  await applies();
}

let failure = null;
let cleaning = false;
const watchdog = setTimeout(() => {
  out(`the proof ran ${WATCHDOG_MIN} minutes: cut off`);
  void finish(new ProofFailure(`exceeded ${WATCHDOG_MIN} minutes`));
}, WATCHDOG_MIN * 60_000);

async function finish(error) {
  if (cleaning) return;
  cleaning = true;
  failure = error ?? failure;
  clearTimeout(watchdog);
  if (failure) {
    out(`FAILED: ${failure.message}`);
    await diagnostics().catch(() => {});
  }
  await cleanup().catch((e) => out(`cleanup failed: ${e.message}`));
  heading("summary");
  for (const r of state.results) out(`${r.ok ? "PASS" : "FAIL"}  ${r.label}`);
  out(failure ? `RESULT: FAILED after ${stamp()}` : `RESULT: PASSED after ${stamp()}`);
  await new Promise((resolve) => (logFile ? logFile.end(resolve) : resolve()));
  process.exit(failure ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
