#!/usr/bin/env node
// Vera Code as a whole, rehearsed in a Docker-in-Docker host: a card delegated in a double of Linear is received, worked by `vera code run` on a paired
// machine in the real run container on the pinned omp, delivered to a double of GitHub over a bare repository, and paid for in the ledger.
//
//   deploy/install/code-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// What is the product and what is not: the services image and the run image are built from this checkout, the installation is made by `install.sh` and
// serves through its own proxy, the head is its release image, the machine runs the client the head serves. The doubles (`code-proof/`): Linear
// (webhook, token and GraphQL), GitHub (App tokens, rulesets, checks, pull requests and git over HTTP), and the model double of the deterministic evals
// (aimock), answering a script. The one change to the images is the proof's certificate authority, which stands for the public one of the three hosts
// and is the one the installation's proxy signs its own certificate with.
//
// The story (`code-proof/story.mjs`), after an install with `features.code` off (no trace of it) and one with it on: the card delegated with no runner
// is answered and queued; a machine is paired and its runner switched on; the card is run, delivered by the project's policy and priced, and what the
// run found is filed or asked; a question is answered from the head; a runner is killed and restarted, stopped and started again; a run is stopped from
// the head; a usage limit parks a run; a second machine that takes no browser card joins, two cards run on the two at once, the browser card waits
// for the right one and one killed half way leaves its card to the other; then `doctor`, and a backup restored over a lost state.
//
// Options:
//   --head-image <ref>    the head's image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --runner-image <ref>  a run image built from this checkout already (default: built here from `deploy/runner/Dockerfile`)
//   --keep                leave the dind and the images at the end, to look inside
//   --log <file>          also write the whole log there
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { copyFileSync, cpSync, createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { DEFAULT_IMAGES } from "../../src/install/render-compose.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { APP_ID, CREDENTIALS } from "./code-proof/tenant.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const ROOT = "/srv/vera";
const TENANT = "vera";
const DOMAIN = "vera.example.test";
const OWNER = "admin@example.test";
const MACHINE = "/srv/machine";
/** The home of the second machine: a runner holds one lock a home, so two on one host need two. */
const SECOND = "/srv/machine-2";
/** The dind's default bridge: its own address on it, and the doubles', the first container started there. */
const GATEWAY = "172.30.0.1";
const DOUBLES_IP = "172.30.0.2";
const FAKED = ["github.com", "api.github.com", "api.linear.app"];
/** The one real host a name leads to: the head's overlay build installs from it what the head image named with `--head-image` does not carry, when it is of an older tree. */
const NPM_REGISTRY = "registry.npmjs.org";
const MODEL = "claude-sonnet-5";
/** Longer than the two minutes under which a limit is the client's own retry (`codeModels.js`). */
const RETRY_AFTER_S = 150;
const WATCHDOG_MIN = 60;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1);
  const header = lines.slice(0, lines.findIndex((l) => !l.startsWith("//"))).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({ options: { "head-image": { type: "string" }, "runner-image": { type: "string" }, keep: { type: "boolean", default: false }, log: { type: "string" } } });
const runId = randomBytes(4).toString("hex");
const name = `cproof-${runId}`;
const tag = `cp-${runId}`;
const servicesImage = `vera-services:${tag}`;
const headImage = `vera-librechat:${tag}-base`;
const runnerImage = `vera-code-runner-proof:${tag}`;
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

/** Runs a command, collecting its output; with `echo` every line is also logged as it arrives. Throws on a non-zero exit with `must`. */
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
        for (const line of lines) if (echo && line.trim() !== "") out(`  ${line.slice(0, 1200)}`);
        sink(chunk);
      };
    };
    child.stdout.setEncoding("utf8").on("data", lineOut((c) => (stdout += c)));
    child.stderr.setEncoding("utf8").on("data", lineOut((c) => (stderr += c)));
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if (mustPass && result.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(stderr || stdout).trim().split("\n").slice(-8).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}
const docker = (args, o) => run("docker", args, o);
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);

const state = { network: null, dind: false, built: [], work: null, results: [] };
const shown = (label) => state.results.push(label);

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) return out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name} && docker network rm ${state.network} && docker rmi ${state.built.join(" ")}; rm -rf ${state.work}`);
  if (state.dind) await docker(["rm", "-fv", name]);
  if (state.network) await docker(["network", "rm", state.network]);
  for (const image of state.built) await docker(["image", "rm", image]);
  if (state.work) rmSync(state.work, { recursive: true, force: true });
  const left = [
    (await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"])).stdout,
    (await docker(["network", "ls", "--filter", `name=${name}`, "--format", "{{.Name}}"])).stdout,
    (await docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"])).stdout.split("\n").filter((ref) => ref.includes(tag)).join("\n"),
  ].join("").trim();
  out(left === "" ? "cleanup: no container, network or image of this run is left" : `cleanup: STILL THERE: ${left}`);
  must(left === "", `the run left ${left} behind`);
}

/** The certificate authority, the certificates and the secrets of one run, in a directory of its own. */
async function secrets() {
  heading("1. the run's certificate authority and secrets");
  mkdirSync(join(homedir(), ".cache", "tmp"), { recursive: true });
  state.work = mkdtempSync(join(homedir(), ".cache", "tmp", "code-proof-"));
  const at = (file) => join(state.work, file);
  const ssl = (...args) => run("openssl", args, { must: true });
  await ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "7", "-subj", "/CN=Vera code proof CA", "-keyout", at("ca.key"), "-out", at("ca.crt"), "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  await ssl("req", "-x509", "-CA", at("ca.crt"), "-CAkey", at("ca.key"), "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "7", "-subj", `/CN=${FAKED[0]}`, "-keyout", at("server.key"), "-out", at("server.crt"), "-addext", `subjectAltName=${FAKED.map((host) => `DNS:${host}`).join(",")}`, "-addext", "basicConstraints=CA:FALSE");
  const app = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  const secret = () => randomBytes(24).toString("hex");
  writeFileSync(at("github-app.pem"), app.privateKey);
  writeFileSync(at("github-app.pub"), app.publicKey);
  writeFileSync(at("github-delivery.token"), `ghp_${secret()}\n`);
  writeFileSync(at("linear.client-id"), `${secret()}\n`);
  writeFileSync(at("linear.client-secret"), `${secret()}\n`);
  writeFileSync(at("linear-webhook.secret"), `${secret()}\n`);
  writeFileSync(at("code.token"), `${secret()}\n`);
  writeFileSync(at("anthropic-key"), `sk-${secret()}\n`);
  writeFileSync(at("admin-password"), `proof-${secret()}\n`);
  writeFileSync(at("passphrase"), `${secret()}\n`);
}

/** The product's image with the run's authority added: its certificate is the only change. */
async function trusting(base, image, user) {
  const dockerfile = `FROM ${base}\nUSER root\nCOPY ca.crt /usr/local/share/ca-certificates/vera-code-proof.crt\nRUN update-ca-certificates\nENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/vera-code-proof.crt\nUSER ${user}\n`;
  writeFileSync(join(state.work, "Dockerfile.trust"), dockerfile);
  state.built.push(image);
  await docker(["build", "-q", "-f", join(state.work, "Dockerfile.trust"), "-t", image, state.work], { must: true });
}

/** One container build at a time: the box has little memory to spare. */
async function buildImages(head) {
  heading("2. the images, built from this checkout");
  await docker(["image", "inspect", head], { must: true }).catch(() => {
    throw new ProofFailure(`the head's image ${head} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`);
  });
  state.built.push(headImage);
  await docker(["tag", head, headImage], { must: true });
  state.built.push(`${servicesImage}-product`);
  await docker(["build", "-q", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", `${servicesImage}-product`, "."], { cwd: REPO, must: true });
  await trusting(`${servicesImage}-product`, servicesImage, "node");
  out(`built ${servicesImage}`);
  let base = opts["runner-image"];
  if (!base) {
    base = `vera-code-runner:${tag}`;
    state.built.push(base);
    await docker(["build", "-q", "-f", "deploy/runner/Dockerfile", "-t", base, "."], { cwd: REPO, must: true });
  }
  await trusting(base, runnerImage, "node");
  out(`built ${runnerImage}`);
}

async function load(ref) {
  const t0 = Date.now();
  await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s)`);
}

async function startHost() {
  heading("3. the host: docker:dind with no bind mount, the doubles, the images");
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `192.168.${third}.0/24`, "--label", "vera-code-proof=1"]);
    if (made.code === 0) subnet = `192.168.${third}`;
  }
  must(subnet, "no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  const hosts = [...FAKED.flatMap((host) => ["--add-host", `${host}:${DOUBLES_IP}`]), "--add-host", `${DOMAIN}:${GATEWAY}`];
  state.dind = true;
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "5g", "--network", state.network, "--ip", `${subnet}.2`, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "vera-code-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", ...hosts, DIND_IMAGE, `--bip=${GATEWAY}/24`, `--dns=${DOUBLES_IP}`], { must: true });
  for (let i = 0; ; i += 1) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    must(i < 60, "the dind's engine did not answer in 60 s");
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (const ref of [servicesImage, headImage, runnerImage]) await load(ref);
  // The installation reaches no public network, so it is a host with no internet: what compose would pull is loaded, under the names compose gives it.
  const { services } = parseYaml(readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8"), { merge: true });
  for (const image of [services.mongodb.image, DEFAULT_IMAGES.VERA_PROXY_IMAGE]) {
    const ref = image.replace(/^\$\{\w+:-(.*)\}$/, "$1");
    if ((await docker(["image", "inspect", ref])).code !== 0) await docker(["pull", "-q", ref], { must: true });
    // Saved by its tag: an image saved by digest alone loads with no name.
    await load(ref.split("@")[0]);
    await dx(["docker", "image", "inspect", "--format", "{{.Id}}", ref], { must: true });
  }
}

/** What goes into the dind: the doubles' directory, the story's copy of `tools/proofs`, and the secrets the installer reads. */
async function copyProof() {
  const stage = join(state.work, "stage");
  const doubles = join(stage, "doubles");
  const proofs = join(stage, "proofs");
  const secretsDir = join(stage, "secrets");
  for (const dir of [doubles, join(proofs, "code-proof"), join(proofs, "sync-proof"), secretsDir]) mkdirSync(dir, { recursive: true });
  for (const file of ["doubles", "dns", "linear", "github", "model"]) copyFileSync(join(HERE, "code-proof", `${file}.mjs`), join(doubles, `${file}.mjs`));
  for (const file of ["story.mjs", "tenant.mjs"]) copyFileSync(join(HERE, "code-proof", file), join(proofs, "code-proof", file));
  copyFileSync(join(HERE, "head-client.mjs"), join(proofs, "head-client.mjs"));
  copyFileSync(join(HERE, "sync-proof", "tenant-edit.mjs"), join(proofs, "sync-proof", "tenant-edit.mjs"));
  const aimock = dirname(dirname(createRequire(join(REPO, "package.json")).resolve("@copilotkit/aimock")));
  cpSync(aimock, join(doubles, "aimock"), { recursive: true, dereference: true });
  copyFileSync(join(REPO, "src/services/code/fixtures/linear/session-created-delegation.json"), join(doubles, "session-created-delegation.json"));
  for (const file of ["ca.crt", "server.crt", "server.key", "github-app.pub", "github-delivery.token", "linear-webhook.secret"]) copyFileSync(join(state.work, file), join(doubles, file));
  writeFileSync(join(doubles, "config.json"), JSON.stringify({ ip: DOUBLES_IP, registry: (await lookup(NPM_REGISTRY, { family: 4 })).address, gateway: GATEWAY, domain: DOMAIN, owner: OWNER, stranger: "stranger@example.test", appId: APP_ID, retryAfterSeconds: RETRY_AFTER_S, repos: "/tmp/repos" }));
  for (const file of [...Object.values(CREDENTIALS), "anthropic-key", "admin-password", "passphrase", "ca.crt", "ca.key"]) copyFileSync(join(state.work, file), join(secretsDir, file));
  await dx(["mkdir", "-p", "/root/proof"], { must: true });
  await docker(["cp", `${stage}/.`, `${name}:/root/proof`], { must: true });
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  await dx(["chown", "-R", "0:0", "/root/proof"], { must: true });
  await dx(["chmod", "-R", "a+rX", "/root/proof"], { must: true });
}

async function startDoubles() {
  await dx(["docker", "run", "-d", "--name", "proof-doubles", "--user", "0", "-v", "/root/proof/doubles:/proof:ro", servicesImage, "node", "/proof/doubles.mjs", "/proof/config.json"], { must: true });
  const ip = (await dx(["docker", "inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", "proof-doubles"], { must: true })).stdout.trim();
  must(ip === DOUBLES_IP, `the doubles are at ${ip}, not ${DOUBLES_IP}`);
  for (let i = 0; ; i += 1) {
    const logs = await dx(["docker", "logs", "proof-doubles"]);
    if (logs.stdout.includes("doubles listening")) break;
    must(i < 30, `the doubles did not start: ${logs.stdout}${logs.stderr}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  out("the doubles answer: Linear, GitHub, the model, and their names");
  // The proxy makes its certificate from the authority it finds: the run's own, so that whoever trusts it trusts the installation too.
  await dx(["docker", "volume", "create", "vera_proxy-data"], { must: true });
  await dx(["docker", "run", "--rm", "--user", "0", "-v", "vera_proxy-data:/data", "-v", "/root/proof/secrets:/s:ro", servicesImage, "sh", "-c", "mkdir -p /data/caddy/pki/authorities/local && cp /s/ca.crt /data/caddy/pki/authorities/local/root.crt && cp /s/ca.key /data/caddy/pki/authorities/local/root.key && chmod 600 /data/caddy/pki/authorities/local/root.key"], { must: true });
}

const installArgs = () => ["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", TENANT,
  "--domain", DOMAIN, "--ingress", "internal", "--features", "standard", "--no-memory",
  "--anthropic-base-url", `http://${DOUBLES_IP}:4410`, "--anthropic-api-key-file", "/root/proof/secrets/anthropic-key",
  "--admin-email", OWNER, "--admin-password-file", "/root/proof/secrets/admin-password", "--yes"];

let dockerGid = "0";

/** A step of the story, in a container of the services image with the installation, the machine's directory and the engine. */
const inInstall = (command, o = {}) => dx(["docker", "run", "--rm", "--network", "host", "--user", "1000:1000", "--group-add", dockerGid,
  "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${ROOT}:${ROOT}`, "-v", `${MACHINE}:${MACHINE}`,
  "-v", "/root/proof/proofs:/opt/vera/tools/proofs:ro", "-v", "/root/proof/secrets:/run/proof:ro",
  "-e", `HOME=${ROOT}/admin`, "-e", `VERA_SVC_HOME=${ROOT}/home`, "-e", `VERA_ROOT=${ROOT}`, "-e", `VERA_REPO_ROOT=${ROOT}/product`, servicesImage, ...command], o);

async function story(phase) {
  const ran = await inInstall(["node", "tools/proofs/code-proof/story.mjs", phase, "/run/proof/config.json"], { echo: true });
  for (const line of ran.stdout.split("\n")) if (line.startsWith("PASS ")) shown(line.slice(5));
  must(ran.code === 0, `the story's phase "${phase}" failed`);
  return ran.stdout;
}

/** `install.sh` ends with `doctor`. `expected` are the only rows that may fail, which is what exit 1 then says. */
async function install(expected = []) {
  const ran = await dx(installArgs(), { echo: true });
  const failing = `${ran.stdout}${ran.stderr}`.split("\n").filter((line) => line.includes(": fail ("));
  const asExpected = ran.code === 1 && failing.length > 0 && failing.every((line) => expected.some((row) => line.includes(row)));
  must(ran.code === 0 || asExpected, `install.sh exited ${ran.code}: ${failing.join(" | ")}`);
  out(ran.code === 0 ? "install.sh exited 0 (doctor is its last step)" : `install.sh exited 1 for what was expected: ${failing.join(" | ")}`);
}

async function installation() {
  heading("4. install.sh from zero, Vera Code off");
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  await dx(["mkdir", "-p", MACHINE, SECOND], { must: true });
  await dx(["chown", "1000:1000", MACHINE, SECOND], { must: true });
  await dx(["sh", "-c", "cat > /root/proof/secrets/config.json && chmod a+r /root/proof/secrets/config.json"], {
    input: JSON.stringify({ root: ROOT, tenant: TENANT, domain: DOMAIN, ip: DOUBLES_IP, owner: OWNER, stranger: "stranger@example.test", repo: "example/app", modelId: MODEL, runnerImage, servicesImage, machineHome: MACHINE, secondHome: SECOND, secretsDir: "/run/proof", dockerGid }),
    must: true,
  });
  const skipped = await dx([...installArgs(), "--skip-up"], { echo: true });
  must(skipped.code === 0, `install.sh --skip-up exited ${skipped.code}`);
  await story("trim");
  await install();
  await story("off");
  heading("5. features.code on, install.sh again, the app connected");
  await story("enable");
  // The app is connected in the service the install starts, so doctor says it is not yet.
  await install(["code tracker personal-linear: fail (the tracker does not take the app's token (the Linear app is not connected)"]);
  await story("connect");
}

async function doctor() {
  heading("7. doctor");
  const ran = await inInstall(["node", "src/cli/bin/veractl.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`], { echo: true });
  const rows = ran.stdout.split("\n").filter((line) => /\bcode\b/.test(line));
  must(ran.code === 0, "doctor failed");
  must(rows.some((line) => line.includes("code tracker personal-linear")) && rows.some((line) => line.includes("code runner")), `doctor has no rows for the tracker and the runner: ${rows.join(" | ")}`);
  shown("LOR-1663: doctor passes the code service, its tracker and its runner");
}

async function restore() {
  heading("8. a backup, the code state lost, restored");
  const board = async () => (await story("board")).split("\n").find((line) => line.includes("board: ")).split("board: ")[1];
  // The runner is stopped first: what the board holds does not move under the copy.
  await dx(["docker", "stop", "-t", "60", "proof-runner"], { must: true });
  const before = await board();
  const installer = (...args) => dx(["sh", "/root/install.sh", ...args, "--root", ROOT, "--passphrase-file", "/root/proof/secrets/passphrase"], { echo: true, must: true });
  await dx(["mkdir", "-p", "/srv/backups"], { must: true });
  await dx(["chown", "1000:1000", "/srv/backups"], { must: true });
  await installer("backup", "--out", "/srv/backups");
  const archive = (await dx(["sh", "-c", "ls /srv/backups/* | head -1"], { must: true })).stdout.trim();
  await dx(["docker", "stop", "vera-code"], { must: true });
  await dx(["rm", `${ROOT}/home/.local/state/vera/${TENANT}/code/board.json`], { must: true });
  // `restore` ends as the installer does, with `doctor`: it has to pass.
  await installer("restore", archive, "--force");
  const after = await board();
  must(after === before, `the restored state is not the one backed up: ${after} instead of ${before}`);
  shown("LOR-1663: a restored backup brings the service's state back");
  out(`restored: ${after}`);
}

async function diagnostics() {
  heading("diagnostics");
  if (!state.dind) return;
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  for (const c of ["vera-librechat", "vera-code", "vera-escalation", "vera-proxy", "proof-doubles"]) {
    const logs = await dx(["docker", "logs", "--tail", "30", c]);
    out(`--- ${c}\n${(logs.stdout + logs.stderr).trim().split("\n").map((l) => l.slice(0, 400)).join("\n")}`);
  }
}

async function main() {
  const head = opts["head-image"] ?? defaultBaseImage(REPO);
  out(`code proof ${runId}: head ${head}, product ${tag}`);
  await secrets();
  await buildImages(head);
  await startHost();
  await copyProof();
  await startDoubles();
  await installation();
  heading("6. the story");
  await story("story");
  await doctor();
  await restore();
}

let failure = null;
let finishing = false;
const watchdog = setTimeout(() => void finish(new ProofFailure(`exceeded ${WATCHDOG_MIN} minutes`)), WATCHDOG_MIN * 60_000);

async function finish(error) {
  if (finishing) return;
  finishing = true;
  failure = error ?? failure;
  clearTimeout(watchdog);
  if (failure) {
    out(`FAILED: ${failure.message}`);
    await diagnostics().catch(() => {});
  }
  await cleanup().catch((e) => {
    failure ??= e;
    out(`cleanup failed: ${e.message}`);
  });
  heading("summary");
  for (const line of state.results) out(`PASS  ${line}`);
  out(failure ? `RESULT: FAILED after ${stamp()}` : `RESULT: PASSED after ${stamp()} (${state.results.length} things shown)`);
  await new Promise((resolve) => (logFile ? logFile.end(resolve) : resolve()));
  process.exit(failure ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
