#!/usr/bin/env node
// LOR-813: the installation's GitHub App, proven in a Docker-in-Docker host: an administrator makes the app through GitHub's manifest flow, two people connect their own GitHub, the
// installation clones with a token of the app, a coding agent works on a repository with an installation token narrowed to that one repository (renewed while it works, past the token's
// own lifetime), opens its pull request through the run's own channel as the person who asked, a person is refused a repository she cannot push to or the app is not on, and none of the
// secrets or tokens is anywhere it should not be.
//
//   deploy/install/github-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// What is the product and what is not:
//
//   the product    the services image and the worker image built from this checkout, `install.sh` (the compose profile, `harness: container`), the head and its callback routes, the Settings
//                  service and its GitHub App code (the manifest flow, the sealed secrets, the user authorization and its renewal, the installation tokens, the pull request), the dispatch
//                  service and its clone, its reservation check, its run channel and its supervisor, the agent container made through the agents' docker guard, git's credential helper
//                  and `gh` of the worker image
//   the doubles    a stand-in for a GitHub Enterprise server (`github-proof/stub-github.mjs` over `github-proof/github-model.mjs`: the manifest conversion, the app's signed token, installation
//                  tokens narrowed to repositories that run out after 20 seconds, a person's access token that runs out after 45 and a single-use refresh token, pull requests whose author is
//                  whoever's token opened them, git smart HTTP with `git http-backend`), on `git.stub.test`, HTTPS on 443 with a certificate of a throwaway CA made by this run. The CA is
//                  trusted by an extra layer on the services image and on the worker image (the system store and NODE_EXTRA_CA_CERTS): that layer is the proof's own, a real GitHub needs none.
//                  The person's browser: `github-proof/steps.mjs`, which follows the redirects GitHub's pages answer, as a signed-in person named by a header. The coding agent: the worker
//                  image's `omp` is replaced by `packages/omp-rpc/fake-omp.fixture.mjs`, which really runs the commands its script names (`exec`) and calls a tool of
//                  the run's channel (`mcp`): print its environment names, edit a file, commit, `git push`, wait for the first token to run out, push again, `gh api`, `open_pull_request`
//   in the dind    no egress policy: this is not the isolation proof (`isolation-proof.sh`). The dind has no bind mount, and is removed with everything it made
//
// In order: 1 images and CA  2 the dind, the images streamed in  3 `install.sh` (standard preset, then trimmed to dispatch and Settings: no memory) on the compose profile
// 4 the stand-in on the agents' network, its name in the services' hosts  5 the steps (`github-proof/steps.mjs`, inside the installation) with the stand-in's log read after each
// 6 where the secrets and the tokens are, and where they are not (`github-proof/evidence.mjs`).
//
// Options:
//   --head-image <ref>   the head's base image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --tag <tag>          the tag of the product images this run builds (default: ghp-<run id>)
//   --reuse-images       the product images for --tag are already here: do not build them (and do not remove them)
//   --keep               leave the dind running at the end (it is named in the last line); remove it with `docker rm -fv <name>`
//   --attach <name>      carry on in a dind a previous run left with --keep (it is installed, with the stand-in running): needs --tag, --reuse-images and --only. For iterating on a step; not a proof
//   --only <phases>      comma-separated: app,people,task,refusals,disconnect,evidence (default all, in this order; the phases depend on the ones before them)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { HOST } from "./github-proof/steps.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/assistant";
const TENANT = "assistant";
const ALL_PHASES = ["app", "people", "task", "refusals", "disconnect", "evidence"];
const STUB_ADDRESS = "172.30.5.50";
/** The longest a proof may take before it is cut off and cleaned up. */
const WATCHDOG_MIN = 50;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l, i) => i > 0 && l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({
  options: {
    "head-image": { type: "string" },
    tag: { type: "string" },
    "reuse-images": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    attach: { type: "string" },
    only: { type: "string" },
    log: { type: "string" },
  },
});

const runId = randomBytes(4).toString("hex");
const name = opts.attach ?? `ghproof-${runId}`;
const tag = opts.tag ?? `ghp-${runId}`;
const phases = opts.only ? opts.only.split(",").map((s) => s.trim()) : ALL_PHASES;
for (const p of phases) if (!ALL_PHASES.includes(p)) throw new Error(`--only: unknown phase ${p} (have ${ALL_PHASES.join(", ")})`);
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

/**
 * Runs a command, collecting its output; with `echo` every line is also logged as it arrives. Never throws on a non-zero exit unless `must`.
 * `input` is written to the command's stdin: how a secret reaches a process of this proof without ever being an argument.
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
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
        for (const line of lines) if (echo && line.trim() !== "") out(`  ${line.slice(0, 600)}`);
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
      if (must && result.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(stderr || stdout).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const docker = (args, o) => run("docker", args, o);
/** A command inside the dind. */
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), name, ...args], o);

// ---- state, so cleanup knows what exists ------------------------------------------------------------------------------------------------
const state = { network: null, dind: false, built: [], stage: [], dindIp: null, control: null, stubOffset: 0, results: [] };

function stageDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-${label}-`));
  state.stage.push(dir);
  return dir;
}

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) {
    out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name}${state.network ? ` && docker network rm ${state.network}` : ""}`);
  } else {
    if (state.dind) await docker(["rm", "-fv", name]);
    if (state.network) await docker(["network", "rm", state.network]);
  }
  for (const image of opts["reuse-images"] ? [] : state.built) await docker(["image", "rm", "-f", image]);
  for (const dir of state.stage) rmSync(dir, { recursive: true, force: true });
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  const images = await docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", "--filter", `reference=*:${tag}*`]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" && images.stdout.trim() === "" ? "cleanup: no container, network, volume, image or temporary directory of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()} ${images.stdout.trim()}`);
}

// ---- the throwaway CA and the stand-in's certificate -----------------------------------------------------------------------------------

/** A CA made now, and a certificate of it for the stand-in's name (a SAN: the clients check it). Returns the directory holding ca.crt, server.crt and server.key (the CA's own key is deleted). */
async function makePki() {
  const dir = stageDir("pki");
  const openssl = (args) => run("openssl", args, { cwd: dir, must: true });
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=github-proof throwaway CA"]);
  await openssl(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${HOST}`]);
  writeFileSync(join(dir, "san.cnf"), `subjectAltName=DNS:${HOST}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
  await openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "san.cnf"]);
  rmSync(join(dir, "ca.key"));
  out(`made a throwaway CA and a certificate for ${HOST} (valid two days; the CA's key is deleted)`);
  return dir;
}

// ---- images ---------------------------------------------------------------------------------------------------------------------------

const servicesImage = `assistant-services:${tag}`;
const servicesBase = `assistant-services-base:${tag}`;
const workerBase = `assistant-worker-base:${tag}`;
const workerImage = `assistant-worker:${tag}`;
const stubImage = `github-stub:${tag}`;

/** The one line that makes a throwaway CA trusted: the system store (git, curl, gh) and NODE_EXTRA_CA_CERTS (Node's own store). A real GitHub needs none of it. */
const CA_LAYER = `USER root
COPY ca.crt /usr/local/share/ca-certificates/github-proof-ca.crt
RUN update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/github-proof-ca.crt
`;

/** The first installation token lives this long on the stand-in (an hour on GitHub), and a person's access token this long (eight hours on GitHub): short, so what a long run needs is what the proof shows. */
const TOKEN_TTL_SEC = 20;
const USER_TTL_SEC = 45;

/** The coding agent's script: what the stub agent really runs in the run's worktree. It prints the names of its environment, never a value. */
const AGENT_SCRIPT = [
  { msg: "the stub agent starts" },
  { exec: 'echo "env names: $(env | cut -d= -f1 | grep -E \'^(ASSISTANT_|GH_|GITHUB_)\' | sort | tr \'\\n\' \' \')"; echo "origin: $(git remote get-url origin)"; echo "branch: $(git rev-parse --abbrev-ref HEAD)"; echo "credential helper: $(git config --get credential.helper)"; echo "gh: $(command -v gh)"' },
  { exec: 'echo "proof run $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> PROOF.md; git status --short' },
  { exec: 'b=$(git rev-parse --abbrev-ref HEAD); git checkout -B "$b" 2>&1; git -c user.name="Stub agent" -c user.email="agent@example.test" add PROOF.md && git -c user.name="Stub agent" -c user.email="agent@example.test" commit -q -m "proof: the stub agent edits PROOF.md" && git log --oneline -1' },
  { exec: 'echo "git push origin HEAD (the first token):"; GIT_TERMINAL_PROMPT=0 git push origin HEAD 2>&1' },
  { exec: `echo "waiting while the first installation token runs out (it lives ${TOKEN_TTL_SEC} s on the stand-in)"; sleep ${TOKEN_TTL_SEC + 6}; echo "waited ${TOKEN_TTL_SEC + 6} s"` },
  { exec: 'echo "proof run again $(date -u +%H:%M:%S)" >> PROOF.md; git -c user.name="Stub agent" -c user.email="agent@example.test" commit -q -am "proof: the stub agent works on" && git log --oneline -1; echo "git push origin HEAD (after the first token ran out):"; GIT_TERMINAL_PROMPT=0 git push origin HEAD 2>&1' },
  { exec: 'repo=$(git remote get-url origin | sed -E "s#^https://[^/]+/##; s#\\.git\\$##"); echo "gh api repos/$repo (after the first token ran out):"; GH_NO_UPDATE_NOTIFIER=1 GH_PROMPT_DISABLED=1 gh api "repos/$repo" --jq .full_name 2>&1 | head -c 300; echo' },
  { mcp: { server: "assistant", name: "open_pull_request", arguments: { title: "Proof: the stub agent edits PROOF.md", body: "Made by the proof's stub agent, with the run's channel." } } },
  { msg: "the stub agent is done" },
];

/** The worker image with `omp` replaced by the stub agent (the one thing of the install that is not the product: a real agent needs a model and an account), and the CA. */
const WORKER_LAYER = (base) => `FROM ${base}
${CA_LAYER}COPY fake-omp.fixture.mjs /opt/proof-stub-agent.mjs
COPY proof-stub-agent.json /opt/proof-stub-agent.json
COPY stub-launcher.js /opt/proof-stub-launcher.js
RUN chmod 644 /opt/proof-stub-agent.mjs /opt/proof-stub-agent.json /opt/proof-stub-launcher.js
USER root
RUN cp /opt/proof-stub-launcher.js /usr/local/bin/omp && chmod 755 /usr/local/bin/omp && echo "stub agent in place of /usr/local/bin/omp"
USER 1000:1000
`;

/** What `omp` becomes: it reads the script and starts the stub. A dynamic import, so it runs whether the package of the entry is a module or not. */
const STUB_LAUNCHER = '#!/usr/bin/env node\nprocess.env.FAKE_AGENT ??= process.getBuiltinModule("node:fs").readFileSync("/opt/proof-stub-agent.json", "utf8");\nimport("/opt/proof-stub-agent.mjs");\n';

async function buildImages(pki) {
  heading("1. images: the product built from this checkout, the CA layer, and the worker with a stub agent");
  state.built.push(servicesBase, servicesImage, workerBase, workerImage);
  if (opts["reuse-images"]) {
    state.built.length = 0;
    for (const image of [servicesImage, workerImage]) await docker(["image", "inspect", image], { must: true });
    out(`reusing ${servicesImage} and ${workerImage}`);
    return;
  }
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", servicesBase, "."], { cwd: REPO, must: true });
  out(`built ${servicesBase}`);
  await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "worker", "-t", workerBase, "."], { cwd: REPO, must: true });
  out(`built ${workerBase}`);
  const servicesCtx = stageDir("services");
  cpSync(join(pki, "ca.crt"), join(servicesCtx, "ca.crt"));
  writeFileSync(join(servicesCtx, "Dockerfile"), `FROM ${servicesBase}\n${CA_LAYER}USER 1000:1000\n`);
  await docker(["build", "-t", servicesImage, servicesCtx], { must: true });
  out(`built ${servicesImage}: ${servicesBase} plus the throwaway CA (the proof's double)`);
  const workerCtx = stageDir("worker");
  cpSync(join(pki, "ca.crt"), join(workerCtx, "ca.crt"));
  cpSync(join(REPO, "packages/omp-rpc/fake-omp.fixture.mjs"), join(workerCtx, "fake-omp.fixture.mjs"));
  writeFileSync(join(workerCtx, "proof-stub-agent.json"), JSON.stringify({ scripts: [AGENT_SCRIPT] }));
  writeFileSync(join(workerCtx, "stub-launcher.js"), STUB_LAUNCHER);
  writeFileSync(join(workerCtx, "Dockerfile"), WORKER_LAYER(workerBase));
  const built = await docker(["build", "-t", workerImage, workerCtx], { must: true });
  out(`built ${workerImage}: ${workerBase} plus the throwaway CA, and ${built.stdout.match(/stub agent in place of .*/)?.[0] ?? "the stub agent in place of omp"}`);
}

// ---- the dind -------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("2. the host: docker:dind with no bind mount, the images streamed in");
  let subnet;
  for (let i = 0; i < 40 && !subnet; i += 1) {
    const third = 100 + Math.floor(Math.random() * 150);
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `192.168.${third}.0/24`, "--label", "assistant-github-proof=1"]);
    if (made.code === 0) subnet = `192.168.${third}`;
  }
  if (!subnet) throw new ProofFailure("no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  state.dindIp = `${subnet}.2`;
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  else out(`${DIND_IMAGE} is already here: no pull`);
  // Memory off in the installation; the dind itself gets a ceiling so a runaway cannot take the box with it.
  await docker(["run", "-d", "--name", name, "--privileged", "--memory", "6g", "--network", state.network, "--ip", state.dindIp, "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "assistant-github-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i += 1) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new ProofFailure("the dind's engine did not answer in 60 s");
  }
  const info = await dx(["docker", "info", "--format", "{{.ServerVersion}} {{.Driver}}"], { must: true });
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", name], { must: true })).stdout);
  const binds = JSON.parse((await docker(["inspect", "--format", "{{json .HostConfig.Binds}}", name], { must: true })).stdout);
  if ((binds ?? []).length > 0 || mounts.some((m) => m.Type === "bind")) throw new ProofFailure(`the dind has a bind mount: ${JSON.stringify(mounts)}`);
  out(`the dind's engine: ${info.stdout.trim()}, address ${state.dindIp}; no host mount: ${mounts.map((m) => `${m.Type} ${m.Destination}`).join(", ")}`);
}

/** `docker save <ref> | docker exec -i <dind> docker load`. */
async function load(ref) {
  const t0 = Date.now();
  const r = await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s) ${r.stdout.trim().split("\n").pop()}`);
}

async function loadImages(headImage) {
  await docker(["image", "inspect", headImage], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headImage} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  for (const ref of [servicesImage, workerImage, headImage]) await load(ref);
  // What the compose file pins by tag alone (the head's database and its search) comes from this machine's store when it is here; the dind pulls what it lacks.
  const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
  const refs = [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@") && /mongo|meilisearch/.test(r)))];
  for (const ref of refs) if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
}

/** The Docker build context as a tar on stdin, so nothing of this machine's disk is bind-mounted into the dind. */
async function buildInDind(label, dir, tagName) {
  const tarball = await new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-C", dir, "-c", "."], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    tar.stdout.on("data", (c) => chunks.push(c));
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new ProofFailure(`tar exited ${code}`))));
  });
  await new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", name, "docker", "build", "-q", "-t", tagName, "-"], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new ProofFailure(`building ${label} exited ${code}`))));
    child.stdin.end(tarball);
  });
}

// ---- the install ----------------------------------------------------------------------------------------------------------------------

let dockerGid = "0";

/** A command in a container of the services image with the installation's root and the proof's directory, on the dind's own network, as `install.sh` starts the installer. */
async function inInstall(command, { echo = true, user = "1000:1000", docker: withDocker = false, extra = [] } = {}) {
  const args = ["docker", "run", "--rm", "--network", "host", "--user", user, ...(withDocker ? ["--group-add", dockerGid, "-v", "/var/run/docker.sock:/var/run/docker.sock"] : []),
    "-v", `${ROOT}:${ROOT}`, "-v", "/root/proof:/proof", "-v", "/root/proof/code:/opt/assistant/packages/install/github-proof:ro",
    "-e", `HOME=${ROOT}/admin`, "-e", `ASSISTANT_SVC_HOME=${ROOT}/home`, "-e", `ASSISTANT_ROOT=${ROOT}`, "-e", `ASSISTANT_REPO_ROOT=${ROOT}/product`, ...extra,
    servicesImage, ...command];
  return dx(args, { echo });
}

const step = (phase, extraArgs = []) => ["node", "packages/install/github-proof/steps.mjs", phase, "--root", ROOT, "--tenant", TENANT, ...extraArgs];

async function install(headImage) {
  heading("3. install.sh from zero on the compose profile, then trimmed to dispatch and Settings (no memory)");
  await dx(["mkdir", "-p", "/root/proof/code", "/root/proof/evidence", "/root/proof/bin"], { must: true });
  await dx(["chmod", "-R", "777", "/root/proof"], { must: true });
  await docker(["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  // The proof's own code, mounted over the image's copy of its directory: what runs inside the installation is this checkout's, whatever the image was built from.
  await docker(["cp", `${join(REPO, "packages/install/github-proof")}/.`, `${name}:/root/proof/code`], { must: true });
  await dx(["sh", "-c", "umask 022; mkdir -p /root/secrets"], { must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n`, must: true });
  await dx(["sh", "-c", "umask 022; cat > /root/secrets/anthropic-key"], { input: `key-${randomBytes(9).toString("hex")}\n`, must: true });
  const args = ["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", TENANT,
    "--domain", "proof.example.test", "--ingress", "none", "--features", "standard",
    "--anthropic-base-url", "http://127.0.0.1:4410", "--anthropic-api-key-file", "/root/secrets/anthropic-key",
    "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--browser-host", "example.com", "--yes"];
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  const first = await dx([...args, "--skip-up"], { echo: true });
  if (first.code !== 0) throw new ProofFailure(`install.sh --skip-up exited ${first.code}`);
  out("install.sh --skip-up wrote and rendered the installation; nothing was started. Now the tenant file is trimmed:");
  const trim = await inInstall(step("tenant-trim"));
  if (trim.code !== 0) throw new ProofFailure("trimming the tenant failed");
  const second = await dx(args, { echo: true });
  if (second.code !== 0) throw new ProofFailure(`install.sh exited ${second.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

// ---- the stand-in ---------------------------------------------------------------------------------------------------------------------

/** Starts the stand-in on the agents' network, gives it the token, puts its name in the dind's hosts and restarts the two services that resolve it through the host. */
async function startStub(pki) {
  heading("4. the GitHub stand-in on git.stub.test, reachable from the services and from an agent's container");
  const ctx = stageDir("stub");
  mkdirSync(join(ctx, "tls"));
  cpSync(join(pki, "server.crt"), join(ctx, "tls", "server.crt"));
  cpSync(join(pki, "server.key"), join(ctx, "tls", "server.key"));
  cpSync(join(REPO, "packages/install/github-proof/stub-github.mjs"), join(ctx, "stub-github.mjs"));
  cpSync(join(REPO, "packages/install/github-proof/github-model.mjs"), join(ctx, "github-model.mjs"));
  writeFileSync(join(ctx, "Dockerfile"), `FROM ${servicesImage}\nUSER root\nWORKDIR /stub\nCOPY stub-github.mjs github-model.mjs /stub/\nCOPY tls /stub/tls\nRUN mkdir -p /stub/log /srv/git\nENV STUB_HOST=${HOST} STUB_TOKEN_TTL_SEC=${TOKEN_TTL_SEC} STUB_USER_TTL_SEC=${USER_TTL_SEC}\nCMD ["node", "/stub/stub-github.mjs"]\n`);
  await buildInDind("the stand-in", ctx, "github-stub");
  // The compose project's agents network exists since `up` (the install made it): the stand-in joins it under the name, so an agent's container resolves it with docker's own DNS.
  await dx(["docker", "run", "-d", "--name", "gh-stub", "--network", "assistant-agents", "--ip", STUB_ADDRESS, "--network-alias", HOST, "--init", "github-stub"], { must: true });
  // The value of the header the proof's own calls to the stand-in carry (`/_stub/*`): made now, given to the stand-in as a file and to the steps as another, never an argument.
  await dx(["sh", "-c", "umask 022; cat > /root/proof/control; : > /root/proof/token"], { input: `${state.control}\n`, must: true });
  await dx(["docker", "cp", "/root/proof/control", "gh-stub:/stub/control"], { must: true });
  for (let i = 0; i < 30; i += 1) {
    const logs = await dx(["docker", "logs", "gh-stub"]);
    if (/listens on 443/.test(logs.stdout + logs.stderr)) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 29) throw new ProofFailure(`the stand-in did not start: ${logs.stdout}${logs.stderr}`);
  }
  out(`the stand-in listens on https://${HOST} (443), alias ${HOST} on assistant-agents at ${STUB_ADDRESS}; its control value was written from stdin; installation tokens live ${TOKEN_TTL_SEC} s, a person's access token ${USER_TTL_SEC} s`);
  // The services run on the dind's host network (`network_mode: host`), so docker's DNS does not serve them: the dind's own hosts file does. They read it when they start.
  await dx(["sh", "-c", `echo "${STUB_ADDRESS} ${HOST}" >> /etc/hosts`], { must: true });
  await dx(["docker", "restart", "assistant-dispatch", "assistant-settings"], { must: true });
  await new Promise((r) => setTimeout(r, 8000));
  const probe = async (label, argv) => {
    const r = await dx(argv);
    out(`${label}: ${(r.stdout + r.stderr).trim().replace(/\s+/g, " ").slice(0, 200)}`);
    return r;
  };
  const curl = ["curl", "-sS", "-o", "/dev/null", "-w", "HTTP %{http_code}", `https://${HOST}/api/v3/user`];
  await probe("dispatch container -> /api/v3/user without a token", ["docker", "exec", "assistant-dispatch", ...curl]);
  await probe("settings container (Node, NODE_EXTRA_CA_CERTS) -> /api/v3/user without a token", ["docker", "exec", "assistant-settings", "node", "-e", `fetch("https://${HOST}/api/v3/user").then((r) => console.log("HTTP " + r.status), (e) => console.log("ERROR " + (e.cause?.code ?? e.message)))`]);
  await probe("an agent's container on assistant-agents -> /api/v3/user without a token", ["docker", "run", "--rm", "--network", "assistant-agents", workerImage, ...curl]);
  await probe("the worker image's git credential helper", ["docker", "run", "--rm", workerImage, "sh", "-c", "git config --system --get credential.helper; ls -l /usr/local/bin/git-credential-assistant-github | cut -c1-60"]);
  state.stubOffset = (await stubLog()).length;
  const doctor = await inInstall(["node", "packages/cli/bin/assistant.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`], { docker: true });
  if (doctor.code !== 0) throw new ProofFailure(`doctor --compose exited ${doctor.code}`);
}

/**
 * Every file of the install root that holds the token, one path a line. The services' home (run records, event logs, worktrees, scratch) is small and swept in a tight loop; the administrator's side
 * (credentials, tenant, the services' rendered state) once a second, minus the head's data, the image overlay and the tenant's build files, which are large and hold none of what a run touches.
 * BusyBox's grep, hence find.
 */
const SWEEP_HOME = `find ${ROOT}/home -type f -print0 | xargs -0 -r grep -lF -f /root/proof/token 2>/dev/null`;
const SWEEP_ADMIN = `find ${ROOT}/admin \\( -path '*/overlay' -o -path '*/assistant/data' -o -path '*/tenants/*/build' \\) -prune -o -type f -print0 | xargs -0 -r grep -lF -f /root/proof/token 2>/dev/null`;
const SWEEP = `{ ${SWEEP_HOME}; ${SWEEP_ADMIN}; }`;

/** The watchers of the runs, inside the dind: the agents' containers (inspected and logged while they run), the processes of the dispatch and Settings containers, and a sweep of the install root for the token. */
async function startWatchers() {
  const scripts = {
    "agents.sh": `mkdir -p /root/proof/agents
while [ ! -e /root/proof/stop ]; do
  for n in $(docker ps --filter label=com.assistant.agent=true --format '{{.Names}}'); do
    if [ ! -e "/root/proof/agents/$n.inspect.json" ]; then
      docker inspect "$n" > "/root/proof/agents/$n.inspect.json" 2>/dev/null
      ( docker logs -f "$n" > "/root/proof/agents/$n.log" 2>&1 & )
    fi
  done
  sleep 0.3
done
`,
    // One long-lived loop per container, reading every process's argv as fast as the shell goes (about 150 passes a second in the dispatch container): a clone that takes
    // a third of a second is sampled dozens of times. Each distinct line is kept once (awk), with a numbered line per pass to count the passes.
    "argv.sh": `for c in dispatch settings; do
  docker exec assistant-$c sh -c 'rm -f /tmp/stop-sampler; i=0; while [ ! -e /tmp/stop-sampler ]; do i=$((i+1)); echo "#$i"; for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f" 2>/dev/null; echo; done; done | awk "!s[\\$0]++ { print; fflush() }"' >> /root/proof/argv-$c.log 2>/dev/null &
done
wait
`,
    "sweep.sh": `( while [ ! -e /root/proof/stop ]; do
  ${SWEEP_HOME} >> /root/proof/sweep.log
  sleep 0.05
done ) &
while [ ! -e /root/proof/stop ]; do
  ${SWEEP_ADMIN} >> /root/proof/sweep.log
  sleep 1
done
wait
`,
    // The supervisor's configuration file of a run exists for a moment: copied the instant it appears, so it can be read afterwards.
    "configs.sh": `mkdir -p /root/proof/supervisor
while [ ! -e /root/proof/stop ]; do
  for f in ${ROOT}/home/.cache/tmp/*.supervisor.json; do
    [ -e "$f" ] || continue
    b=$(basename "$f" .json)
    [ -e "/root/proof/supervisor/$b.json" ] || { cp "$f" "/root/proof/supervisor/$b.json" && chmod 644 "/root/proof/supervisor/$b.json"; } 2>/dev/null
  done
  sleep 0.02
done
`,
  };
  await dx(["sh", "-c", "cd /root/proof && rm -rf stop argv-*.log sweep.log canary.log agents supervisor evidence/inspect.json evidence/logs"]);
  for (const [file, text] of Object.entries(scripts)) {
    await dx(["sh", "-c", `cat > /root/proof/bin/${file}`], { input: text, must: true });
    await docker(["exec", "-d", name, "sh", `/root/proof/bin/${file}`], { must: true });
  }
  out("watchers started in the dind: agent containers (inspect + logs), ps argv of dispatch and settings, a sweep of the install root for the token, a copy of each supervisor configuration");
}

// ---- the stand-in's log ---------------------------------------------------------------------------------------------------------------

const stubLog = async () => (await dx(["docker", "exec", "gh-stub", "cat", "/stub/log/requests.jsonl"])).stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** Prints what the stand-in saw since the last call, one line each: who it was (the kind of credential and a fingerprint of it), never a credential. */
async function showStubLog(title, filter = () => true) {
  const all = await stubLog();
  const fresh = all.slice(state.stubOffset).filter(filter);
  state.stubOffset = all.length;
  out(`the stand-in's log, ${title}: ${fresh.length} requests`);
  for (const e of fresh) {
    const what = e.method === "git" ? `git ${e.op} ${e.path}` : `${e.method} ${e.path}${e.grant ? ` (${e.grant})` : ""}${e.narrowedTo ? ` narrowed to ${e.narrowedTo}, ${e.permissions}` : ""}${e.pull ? ` pull request by ${e.pull.author} through a ${e.pull.via} token` : ""}${e.kind === "manifest-form" ? ` manifest ${JSON.stringify(e.manifest)}` : ""}`;
    out(`  stub| ${what}: ${e.auth}${e.as ? ` as ${e.as}` : ""} -> ${e.status}`);
  }
  return fresh;
}

/** What is in the stand-in's repositories now, read from the stand-in itself. */
async function stubRepo(repo) {
  const branches = (await dx(["docker", "exec", "gh-stub", "git", "-C", `/srv/git/${repo}.git`, "branch", "--list"])).stdout.trim().replace(/\n\s*/g, ", ");
  const commits = (await dx(["docker", "exec", "gh-stub", "git", "-C", `/srv/git/${repo}.git`, "log", "--all", "--format=%h %s (%an)", "-6"])).stdout.trim();
  return { branches, commits };
}

/**
 * Everything the stand-in has issued, one per line, in the file the watchers' sweeps and the evidence look for: the app's client secret and a line of its private key, every access, refresh and
 * installation token. Read again after each phase, so a secret made in it is looked for from then on (a sweep reads the file afresh each time it runs).
 */
async function refreshNeedles() {
  const asked = await dx(["docker", "exec", "gh-stub", "node", "-e", `fetch("https://${HOST}/_stub/secrets", { headers: { "x-stub-control": require("fs").readFileSync("/stub/control", "utf8").trim() } }).then((r) => r.json()).then((s) => console.log(JSON.stringify([...s.apps.flatMap((a) => [a.clientSecret, a.privateKeyLine]), ...s.tokens.map((t) => t.token), ...s.refreshTokens])))`], { must: true });
  const needles = JSON.parse(asked.stdout.trim().split("\n").pop()).filter((n) => typeof n === "string" && n.length >= 16);
  await dx(["sh", "-c", "umask 022; cat > /root/proof/token"], { input: `${needles.join("\n")}\n`, must: true });
  return needles.length;
}

// ---- what the proof checks outside the steps -------------------------------------------------------------------------------------------

async function check(label, fn) {
  const t0 = Date.now();
  heading(label);
  try {
    await fn();
    const n = await refreshNeedles();
    out(`the sweeps now look for ${n} secrets and tokens the stand-in has issued`);
    state.results.push({ label, ok: true, seconds: Math.round((Date.now() - t0) / 1000) });
    out(`PASS ${label}`);
  } catch (e) {
    state.results.push({ label, ok: false, seconds: Math.round((Date.now() - t0) / 1000), why: e.message });
    throw e;
  }
}

const stepRun = async (phase) => {
  const r = await inInstall(step(phase));
  if (r.code !== 0) throw new ProofFailure(`the ${phase} steps failed`);
};

async function phaseApp() {
  await stepRun("app");
  const log = await showStubLog("after the app was made and installed");
  const forms = log.filter((e) => e.kind === "manifest-form");
  const conversions = log.filter((e) => e.kind === "manifest");
  if (forms.length !== 2) throw new ProofFailure(`the stand-in saw ${forms.length} manifest forms, not two`);
  if (conversions.filter((e) => e.status === 201).length !== 1) throw new ProofFailure(`the stand-in converted ${conversions.filter((e) => e.status === 201).length} codes, not exactly one: the refused callbacks must not have reached GitHub`);
  out(`manifest conversion: ${conversions.length} request(s) to POST /app-manifests/<code>/conversions, ${conversions.filter((e) => e.status === 201).length} served (only the real browser's callback reached GitHub; the callbacks refused by the head or by Settings never did)`);
  const asApp = log.filter((e) => e.auth === "app");
  if (asApp.length === 0) throw new ProofFailure("Settings never proved itself to GitHub with the app's signed token");
  out(`calls made with the app's signed token: ${asApp.length}, answered ${[...new Set(asApp.map((e) => e.status))].join("/")} (${[...new Set(asApp.map((e) => e.path.replace(/\d+/g, "N")))].join("; ")})`);
}

async function phasePeople() {
  await stepRun("people");
  const log = await showStubLog("after the two people connected, were asked about, and the repositories were cloned");
  const grants = log.filter((e) => e.kind === "oauth");
  const refreshed = grants.filter((e) => e.grant === "refresh" && e.status === 200 && !e.error);
  out(`the person's token endpoint: ${grants.filter((e) => e.grant === "code").length} code exchanges, ${refreshed.length} renewals (the access token lives ${USER_TTL_SEC} s on the stand-in, so it is renewed before its next use)`);
  if (refreshed.length === 0) throw new ProofFailure("no access token was renewed with its refresh token");
  const git = log.filter((e) => e.method === "git");
  const clones = git.filter((e) => e.op === "fetch" && /acme\/(widgets|gadgets)$/.test(e.path) && e.auth.startsWith("installation:") && e.status === 200);
  if (clones.length === 0) throw new ProofFailure("the stand-in saw no authenticated clone of acme/widgets or acme/gadgets");
  out(`clone of the private repositories: ${clones.length} authenticated request(s) served, every one with an installation token (${[...new Set(clones.map((e) => `${e.path} ${e.auth}`))].join("; ")})`);
  if (git.some((e) => e.auth.startsWith("user:"))) throw new ProofFailure("a person's own token was used for git");
  const mints = log.filter((e) => e.narrowedTo);
  out(`installation tokens made: ${mints.length}, each narrowed to ${[...new Set(mints.map((e) => `${e.narrowedTo} ${e.permissions}`))].join(" | ")}`);
  if (mints.some((e) => e.narrowedTo.includes("*") || e.narrowedTo.includes(","))) throw new ProofFailure("a token was made for more than one repository");
}

async function phaseTask() {
  await stepRun("task");
  const log = await showStubLog("after alice's run");
  const pushes = log.filter((e) => e.method === "git" && e.op === "push" && e.path === "acme/widgets" && e.status === 200);
  if (pushes.length < 2) throw new ProofFailure(`the stand-in saw ${pushes.length} successful pushes of the run, not two`);
  const prints = [...new Set(pushes.map((e) => e.auth))];
  if (prints.length < 2 || !pushes.every((e) => e.auth.startsWith("installation:"))) throw new ProofFailure(`the two pushes did not use two different installation tokens (${prints.join(", ")})`);
  out(`the run's pushes: ${pushes.map((e) => e.auth).join(" then ")}: two installation tokens, the second made after the first ran out`);
  const old = JSON.parse((await dx(["docker", "exec", "gh-stub", "node", "-e", `fetch("https://${HOST}/_stub/oldest-installation-token", { headers: { "x-stub-control": require("fs").readFileSync("/stub/control", "utf8").trim() } }).then((r) => r.json()).then((j) => console.log(JSON.stringify(j)))`], { must: true })).stdout.trim().split("\n").pop());
  out(`a replay of the oldest installation token (${old.fingerprint}) against acme/widgets now: ok ${old.ok}, HTTP ${old.status}`);
  if (old.ok !== false || old.status !== 401) throw new ProofFailure("the oldest installation token is still good: the proof's tokens do not run out");
  const gh = log.filter((e) => e.method === "GET" && e.path === "/repos/acme/widgets" && e.auth.startsWith("installation:"));
  if (gh.length === 0) throw new ProofFailure("`gh` never reached the stand-in with an installation token");
  out(`gh api repos/acme/widgets: ${gh.length} request(s) with an installation token (${gh.map((e) => e.auth).join(", ")}), made after the first token ran out`);
  const pr = log.find((e) => e.method === "POST" && /\/pulls$/.test(e.path) && e.pull);
  if (!pr || pr.pull.via !== "user" || pr.pull.author !== "alice-gh" || pr.status !== 201) throw new ProofFailure(`the pull request was not opened as alice with her own token: ${JSON.stringify(pr)}`);
  out(`the pull request: #${pr.pull.number} on acme/widgets, author ${pr.pull.author}, opened through a ${pr.pull.via} token (${pr.auth}): the person's own, held by the Settings service; no request of the agent's carried it`);
  if (log.some((e) => e.method === "git" && e.auth.startsWith("user:"))) throw new ProofFailure("a person's own token reached git");
  const repo = await stubRepo("acme/widgets");
  out(`in the stand-in's acme/widgets now: branches ${repo.branches}`);
  for (const l of repo.commits.split("\n")) out(`  stub| ${l}`);
  if (!/dispatch\//.test(repo.branches)) throw new ProofFailure("the run's branch is not in the stand-in's repository");
}

async function phaseRefusals() {
  await stepRun("refusals");
  const log = await showStubLog("after the refused runs and bob's run");
  const pulls = log.filter((e) => e.pull);
  if (pulls.some((e) => e.pull.via !== "user")) throw new ProofFailure("a pull request was opened with something other than a person's token");
  out(`pull requests opened in this phase: ${pulls.map((e) => `${e.path} by ${e.pull.author} (${e.pull.via})`).join("; ")}`);
}

async function phaseDisconnect() {
  await stepRun("disconnect");
  const log = await showStubLog("after alice disconnected");
  const revoked = log.filter((e) => e.method === "DELETE" && /\/applications\/.*\/token$/.test(e.path));
  if (revoked.length === 0) throw new ProofFailure("her token was not revoked at GitHub");
  out(`revocations at GitHub: ${revoked.length} (DELETE /applications/<client id>/token, authenticated with the app's client credentials)`);
}

async function phaseEvidence() {
  heading("6. where the secrets and the tokens are");
  await dx(["touch", "/root/proof/stop"]);
  for (const c of ["dispatch", "settings"]) await dx(["docker", "exec", `assistant-${c}`, "touch", "/tmp/stop-sampler"]);
  await new Promise((r) => setTimeout(r, 3000));
  const n = await refreshNeedles();
  out(`looking for ${n} strings: the app's client secret, a line of its private key, and every access, refresh and installation token the stand-in issued`);
  // One more sweep after the watchers stopped, and a positive control: a file made now that holds the strings must be found by the same command (a sweep that finds nothing proves nothing until it is shown to find something).
  await dx(["sh", "-c", `${SWEEP} >> /root/proof/sweep.log; true`]);
  await dx(["sh", "-c", `umask 022; cp /root/proof/token ${ROOT}/home/proof-canary.txt; ${SWEEP} > /root/proof/canary.log; rm -f ${ROOT}/home/proof-canary.txt; true`]);
  const ids = (await dx(["docker", "ps", "-aq"], { must: true })).stdout.split("\n").filter(Boolean);
  await dx(["sh", "-c", `docker inspect ${ids.join(" ")} > /root/proof/evidence/inspect.json`], { must: true });
  await dx(["sh", "-c", `mkdir -p /root/proof/evidence/logs; for n in $(docker ps -a --format '{{.Names}}'); do docker logs "$n" > "/root/proof/evidence/logs/$n.log" 2>&1; done`], { must: true });
  out(`collected: docker inspect of ${ids.length} containers (the stand-in included), docker logs of each, the watchers' files`);
  const r = await inInstall(["node", "packages/install/github-proof/evidence.mjs", "--root", ROOT, "--tenant", TENANT], { user: "1000:1000" });
  if (r.code !== 0) throw new ProofFailure("a secret or a token is in a place it should not be");
  const answers = await inInstall(step("answers"));
  if (answers.code !== 0) throw new ProofFailure("a secret appeared in an answer of the routes");
  // The stand-in itself: it issued them, and holds them in memory; its own request log must hold none.
  const held = (await dx(["sh", "-c", "docker cp gh-stub:/stub/log/requests.jsonl /root/proof/stub-requests.jsonl && grep -c -F -f /root/proof/token /root/proof/stub-requests.jsonl; true"])).stdout.trim().split("\n").pop();
  out(`the stand-in's own request log, lines holding one of them: ${held} (the stand-in logs a fingerprint, never a token)`);
  if (held !== "0") throw new ProofFailure("the stand-in's request log holds a secret");
}

const PHASE_FN = { app: phaseApp, people: phasePeople, task: phaseTask, refusals: phaseRefusals, disconnect: phaseDisconnect, evidence: phaseEvidence };

// ---- main -----------------------------------------------------------------------------------------------------------------------------

async function diagnostics() {
  heading("diagnostics");
  if (!state.dind) return;
  const ps = await dx(["docker", "ps", "-a", "--format", "{{.Names}}\t{{.Status}}"]);
  out(`containers in the dind:\n${ps.stdout}`);
  const bad = ps.stdout.split("\n").filter((l) => /unhealthy|Exited|Restarting/.test(l)).map((l) => l.split("\t")[0]);
  for (const container of bad.slice(0, 6)) {
    const logs = await dx(["docker", "logs", "--tail", "25", container]);
    out(`--- ${container}\n${(logs.stdout + logs.stderr).trim()}`);
  }
  const stub = await dx(["docker", "logs", "--tail", "15", "gh-stub"]);
  out(`--- gh-stub\n${(stub.stdout + stub.stderr).trim()}`);
  for (const c of ["assistant-dispatch", "assistant-settings"]) {
    const logs = await dx(["docker", "logs", "--tail", "20", c]);
    out(`--- ${c}\n${(logs.stdout + logs.stderr).trim()}`);
  }
}

async function main() {
  const headImage = opts["head-image"] ?? defaultBaseImage(REPO);
  // Made now and given to the stand-in and to the steps alone: the value of the header their calls to the stand-in's controls carry.
  state.control = `control-${randomBytes(18).toString("hex")}`;
  out(`github proof ${runId}: head ${headImage}, product ${tag}, phases ${phases.join(",")}`);
  if (opts.attach) {
    if (!opts.tag || !opts["reuse-images"] || !opts.only) throw new ProofFailure("--attach needs --tag, --reuse-images and --only");
    opts.keep = true;
    state.dind = true;
    const net = JSON.parse((await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", name], { must: true })).stdout);
    state.network = Object.keys(net)[0];
    dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
    // Only what the stand-in was given is meaningful: read it back, and the stand-in's log offset.
    state.control = (await dx(["cat", "/root/proof/control"], { must: true })).stdout.trim();
    state.stubOffset = (await stubLog()).length;
    await docker(["cp", `${join(REPO, "packages/install/github-proof")}/.`, `${name}:/root/proof/code`], { must: true });
    await startWatchers();
    out(`attached to ${name}; the stand-in's log holds ${state.stubOffset} requests already`);
  } else {
    const pki = await makePki();
    await buildImages(pki);
    await startDind();
    heading("2b. the images");
    await loadImages(headImage);
    await install(headImage);
    await startStub(pki);
    await startWatchers();
  }
  heading("5. what an administrator and the agents do with it");
  const labels = {
    app: "1-3. an administrator makes the GitHub app through the manifest flow, through the head's callback; it is installed on an organisation",
    people: "4-6. two people connect their own GitHub, a state of another's completes nothing, tokens are renewed; the repositories are cloned with a token of the app",
    task: "7. alice's run on widgets: a token narrowed to that repository, renewed past its own lifetime, push, gh and the pull request as alice",
    refusals: "8. a run on a repository she can only read, one the app is not on, and a person with no access are refused at reservation, with words",
    disconnect: "9. alice disconnects: her token is revoked and her next run is refused",
    evidence: "10. no secret and no token of the app or of a person is anywhere it should not be",
  };
  for (const p of phases) await check(labels[p], PHASE_FN[p]);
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
  for (const r of state.results) out(`${r.ok ? "PASS" : "FAIL"}  ${r.label} (${r.seconds} s)${r.ok ? "" : `: ${r.why}`}`);
  out(failure ? `RESULT: FAILED after ${stamp()}` : `RESULT: PASSED after ${stamp()}`);
  // The log file is flushed before the process ends: its last lines are the result.
  await new Promise((resolve) => (logFile ? logFile.end(resolve) : resolve()));
  process.exit(failure ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
