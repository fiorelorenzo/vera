#!/usr/bin/env node
// LOR-769: the install, from zero, in a host that has nothing of this machine and no way to reach it.
//
//   deploy/install/isolation-proof.sh [options]        (takes the box's DinD lock, then runs this)
//
// What it does, in order, and what makes each step count:
//
//   1  builds the product's images from this checkout, and a copy of the worker image whose `omp` is a stub agent
//   2  starts `docker:dind` on a network of its own, with NO bind mount (only the engine's own anonymous volume), and puts the
//      egress policy (`isolation-egress.mjs`) in its network namespace: the public internet is allowed, and everything else is refused,
//      logged and counted: 100.64.0.0/10, 10/8, 172.16/12 outside the dind, 192.168/16, link-local, loopback and every address of this machine.
//      It is also a server with a host firewall (LOR-816): the dind's INPUT policy is DROP, with loopback and established connections accepted, as UFW's default is, so a container's
//      connection to an address of the host (a bridge's gateway included) is dropped and logged, and a service of the installation that is reached that way fails the proof.
//      Canaries prove the policy bites (a private address from the dind and from a container, and a listener on a bridge's gateway from a container on that bridge) and that the public internet answers
//   3  streams the images in (`docker save | docker load`), starts the model double (`@copilotkit/aimock`) inside the dind
//   4  runs `install.sh` there, exactly as a person on a fresh server would, preset `full`, memory on, the Anthropic endpoint the double
//   5  `doctor --compose`, a chat turn, the memory model moved onto a plan (the proxy's accounts are a stand-in, `isolation-proof/stub-proxy.mjs`: LOR-816) with every path a host firewall
//      cuts proved from inside a container, a memory round trip through the gate whose extraction goes through Hindsight's model relay, a screen handoff opened through the head, a repo
//      task on a public repository run by the stub agent, which from inside its container uses its run's channel, the memory gate and the model relay, and a browser profile whose
//      signed-in accounts are detected from its cookies (`isolation-steps.mjs`, inside the installation)
//   6  reads the refusal log: ANY refused connection after the canaries fails the proof, with the connection named
//
// The dind and everything in it is removed at the end, also when a step failed or the run was interrupted.
//
// Options:
//   --head-image <ref>   the head's base image (default: the one `deploy/fork/base-image.mjs` names for this source tree)
//   --features <preset>  minimal, standard or full (default full: the handoff needs the browser)
//   --tag <tag>          the tag of the product images this run builds (default: iso-<run id>)
//   --reuse-images       the product images for --tag are already here: do not build them (and do not remove them)
//   --pull               pull every third-party image from its registry, preload nothing from this machine's image store
//   --attach <name>      carry on in a dind a previous run left with --keep (its images, policy and model double are there; needs --tag and --reuse-images): the install runs
//                        again over what it made, then the steps. For iterating on a failing step; not a proof (the canaries are skipped), and the dind is left running too
//   --rebuild            with --attach: build the product images again (under --tag) and load them into the dind first
//   --keep               leave the dind running at the end (it is named in the last line); remove it with `docker rm -fv <name>`
//   --inject-reach <ip>  after the steps, make a container of the installation connect to <ip> (`gateway` means this machine's end of the dind's network):
//                        the proof must fail. How the proof is shown to catch a reach
//   --no-memory          the same preset with memory off (no Hindsight, no memory gate); the `memory` step then has nothing to ask and is left out of the default steps
//   --only <steps>       comma-separated: doctor,chat,plan,memory,handoff,repo-task,accounts,profile-wizard (default all; `plan` needs the install to have memory, and comes before `memory`; `repo-task` brings `plan` with it, since omp is ready only on the pool)
//   --log <file>         also write the whole log there
import { spawn } from "node:child_process";
import { createWriteStream, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { defaultBaseImage } from "../../deploy/fork/base-image.mjs";
import { DIND_IMAGE, needsPull } from "./isolation-image.mjs";
import { STUB_AGENT } from "./isolation-proof/stub-agent-script.mjs";
import { NFLOG_FORWARD, NFLOG_INPUT, NFLOG_OUTPUT, describeRefusal, egressRules, firewallRules, hostAddresses, refusedConnections, tcpdumpArgs } from "./isolation-egress.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = "/srv/assistant";
const TENANT = "assistant";
const DOUBLE_PORT = 4410;
const ALL_STEPS = ["doctor", "chat", "plan", "memory", "handoff", "repo-task", "accounts", "profile-wizard"];
/** The longest a proof may take before it is cut off and cleaned up: the ticket's 30 minutes of work, plus the time to tear down and a margin for a cold image cache. */
const WATCHDOG_MIN = 45;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l, i) => i > 0 && l.startsWith("//")).map((l) => l.replace(/^\/\/ ?/, ""));
  process.stdout.write(`${header.slice(0, header.findIndex((l) => l.startsWith("Options:")) + 20).join("\n")}\n`);
  process.exit(0);
}

const { values: opts } = parseArgs({
  options: {
    "head-image": { type: "string" },
    features: { type: "string", default: "full" },
    tag: { type: "string" },
    "reuse-images": { type: "boolean", default: false },
    pull: { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    attach: { type: "string" },
    rebuild: { type: "boolean", default: false },
    "inject-reach": { type: "string" },
    "no-memory": { type: "boolean", default: false },
    only: { type: "string" },
    log: { type: "string" },
  },
});

const runId = randomBytes(4).toString("hex");
const name = opts.attach ?? `isolation-${runId}`;
const tag = opts.tag ?? `iso-${runId}`;
const steps = opts.only ? opts.only.split(",").map((s) => s.trim()) : opts["no-memory"] ? ALL_STEPS.filter((s) => s !== "memory" && s !== "plan") : ALL_STEPS;
for (const s of steps) if (!ALL_STEPS.includes(s)) throw new Error(`--only: unknown step ${s} (have ${ALL_STEPS.join(", ")})`);
// omp is ready on a compose install when the person holds an account of the subscription pool (or the installation gives it a key), and the `plan` step is what puts this installation on the pool (with the stand-in
// proxy's accounts): a repo task asked for without it would be refused at dispatch by the readiness check, as it should be, so the plan comes first.
if (opts.only && steps.includes("repo-task") && !steps.includes("plan") && !opts["no-memory"]) steps.splice(0, steps.length, ...ALL_STEPS.filter((s) => s === "plan" || steps.includes(s)));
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
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
function run(cmd, args, { input, echo = false, must = false, cwd, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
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
      if (must && result.code !== 0) reject(new ProofFailure(`${cmd} ${args.slice(0, 6).join(" ")} exited ${result.code}: ${(stderr || stdout).trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(result);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const docker = (args, o) => run("docker", args, o);
/** A command inside the dind. */
const dx = (args, o = {}) => run("docker", ["exec", ...(o.input !== undefined ? ["-i"] : []), ...(o.env ?? []).flatMap((e) => ["-e", e]), name, ...args], o);

// ---- state, so cleanup knows what exists ------------------------------------------------------------------------------------------------
const state = { network: null, dind: false, built: [], stage: [], dindIp: null, gateway: null, baseline: new Set(), results: [] };

function stageDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `${name}-${label}-`));
  state.stage.push(dir);
  return dir;
}

async function cleanup() {
  heading("cleanup");
  if (opts.keep && state.dind) {
    out(`--keep: the dind ${name} is left running; remove it with: docker rm -fv ${name} && docker network rm ${state.network}`);
  } else {
    if (state.dind) await docker(["rm", "-fv", name]);
    if (state.network) await docker(["network", "rm", state.network]);
  }
  for (const image of opts["reuse-images"] ? [] : state.built) await docker(["image", "rm", "-f", image]);
  for (const dir of state.stage) rmSync(dir, { recursive: true, force: true });
  const left = await docker(["ps", "-a", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
  out(opts.keep ? "cleanup: kept on request" : left.stdout.trim() === "" ? "cleanup: no container, network, volume or temporary directory of this run is left" : `cleanup: STILL THERE: ${left.stdout.trim()}`);
}

// ---- images ---------------------------------------------------------------------------------------------------------------------------

const servicesImage = `assistant-services:${tag}`;
const workerBase = `assistant-worker-base:${tag}`;
const workerImage = `assistant-worker:${tag}`;

function browserImage() {
  const chrome = readFileSync(join(REPO, "deploy/browser-container/Dockerfile"), "utf8").match(/^ARG CHROME_VERSION=(\S+)/m)?.[1];
  const mcp = JSON.parse(readFileSync(join(REPO, "deploy/browser-container/package.json"), "utf8")).dependencies["chrome-devtools-mcp"];
  return `assistant-browser:${chrome}-mcp${mcp}`;
}

/** The worker image with `omp` replaced by the stub agent: the one thing of the install that is not the product, since a real agent needs a model and an account. */
const STUB_DOCKERFILE = (base) => `FROM ${base}
USER root
COPY fake-omp.fixture.mjs /opt/proof-stub-agent.mjs
COPY proof-stub-agent.json /opt/proof-stub-agent.json
COPY stub-launcher.js /opt/proof-stub-launcher.js
RUN chmod 644 /opt/proof-stub-agent.mjs /opt/proof-stub-agent.json /opt/proof-stub-launcher.js
RUN cp /opt/proof-stub-launcher.js /usr/local/bin/omp && chmod 755 /usr/local/bin/omp && echo "stub agent in place of /usr/local/bin/omp"
USER 1000:1000
`;

/** What the agent's ACP entry becomes: it reads the script (`isolation-proof/stub-agent-script.mjs`) and starts the stub. A dynamic import, so it runs whether the package of the entry is a module or not. */
const STUB_LAUNCHER = '#!/usr/bin/env node\nprocess.env.FAKE_AGENT ??= process.getBuiltinModule("node:fs").readFileSync("/opt/proof-stub-agent.json", "utf8");\nimport("/opt/proof-stub-agent.mjs");\n';

async function buildImages(force = false) {
  heading("1. images: the product built from this checkout, and the worker with a stub agent");
  if (opts["reuse-images"] && !force) {
    for (const image of [servicesImage, workerImage]) await docker(["image", "inspect", image], { must: true });
    out(`reusing ${servicesImage} and ${workerImage}`);
  } else {
    state.built.push(servicesImage, workerBase, workerImage);
    await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "services", "-t", servicesImage, "."], { cwd: REPO, must: true, echo: false });
    out(`built ${servicesImage}`);
    await docker(["build", "-f", "deploy/install/Dockerfile", "--target", "worker", "-t", workerBase, "."], { cwd: REPO, must: true });
    out(`built ${workerBase}`);
    const ctx = stageDir("stub");
    cpSync(join(REPO, "packages/omp-rpc/fake-omp.fixture.mjs"), join(ctx, "fake-omp.fixture.mjs"));
    writeFileSync(join(ctx, "stub-launcher.js"), STUB_LAUNCHER);
    writeFileSync(join(ctx, "proof-stub-agent.json"), JSON.stringify(STUB_AGENT));
    writeFileSync(join(ctx, "Dockerfile"), STUB_DOCKERFILE(workerBase));
    const built = await docker(["build", "-t", workerImage, ctx], { must: true });
    out(`built ${workerImage}: ${built.stdout.match(/stub agent in place of .*/)?.[0] ?? "the stub agent is in place"}`);
  }
  // Always built (a cache hit costs seconds): an image left on this machine by an earlier build is not what this checkout builds.
  const browser = browserImage();
  await docker(["build", "-q", "-t", browser, "deploy/browser-container"], { cwd: REPO, must: true });
  out(`built ${browser}`);
  return browser;
}

// ---- the dind -------------------------------------------------------------------------------------------------------------------------

async function startDind() {
  heading("2. the isolated host: docker:dind on a network of its own, no bind mount, the egress policy in its namespace");
  // A subnet no network of this machine's engine uses: docker refuses an overlap, and the dind's own bridges (172.17/16, the install's 172.30.x.x) stay clear of it.
  let subnet;
  for (let i = 0; i < 40 && !subnet; i++) {
    const third = 100 + Math.floor(Math.random() * 150);
    const candidate = `192.168.${third}`;
    const made = await docker(["network", "create", `${name}-net`, "--subnet", `${candidate}.0/24`, "--label", "assistant-isolation-proof=1"]);
    if (made.code === 0) subnet = candidate;
  }
  if (!subnet) throw new ProofFailure("no free 192.168.x.0/24 for the dind's network");
  state.network = `${name}-net`;
  state.dindIp = `${subnet}.2`;
  state.gateway = `${subnet}.1`;
  // Public resolvers only: the dind's name lookups must not ask this machine's resolver. IPv6 off: the policy is an IPv4 one.
  const held = await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", DIND_IMAGE]);
  if (needsPull(held.code === 0 ? held.stdout.trim() : "")) await docker(["pull", "-q", DIND_IMAGE], { must: true });
  else out(`${DIND_IMAGE} is already here: no pull`);
  await docker(["run", "-d", "--name", name, "--privileged", "--network", state.network, "--ip", state.dindIp, "--dns", "1.1.1.1", "--dns", "8.8.8.8",
    "--sysctl", "net.ipv6.conf.all.disable_ipv6=1", "--label", "assistant-isolation-proof=1", "-e", "DOCKER_TLS_CERTDIR=", "-v", "/var/lib/docker", DIND_IMAGE], { must: true });
  state.dind = true;
  for (let i = 0; i < 60; i++) {
    if ((await dx(["docker", "info", "--format", "{{.ServerVersion}}"])).code === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 59) throw new ProofFailure("the dind's engine did not answer in 60 s");
  }
  const info = await dx(["docker", "info", "--format", "{{.ServerVersion}} {{.Driver}}"], { must: true });
  out(`the dind's engine: ${info.stdout.trim()}, network ${state.network} (${subnet}.0/24), address ${state.dindIp}`);

  // The container has nothing of this machine: its only mount is the engine's own volume.
  const mounts = JSON.parse((await docker(["inspect", "--format", "{{json .Mounts}}", name], { must: true })).stdout);
  const binds = JSON.parse((await docker(["inspect", "--format", "{{json .HostConfig.Binds}}", name], { must: true })).stdout);
  if ((binds ?? []).length > 0 || mounts.some((m) => m.Type === "bind")) throw new ProofFailure(`the dind has a bind mount: ${JSON.stringify(mounts)}`);
  out(`no host mount: ${mounts.map((m) => `${m.Type} ${m.Destination}`).join(", ")}`);

  await dx(["apk", "add", "--no-cache", "tcpdump"], { must: true });
  const route = (await dx(["ip", "route", "show", "default"], { must: true })).stdout;
  const gateway = route.match(/default via (\S+)/)?.[1] ?? state.gateway;
  const hostIps = hostAddresses(networkInterfaces());
  const rules = egressRules({ hostIps, gateway });
  for (const rule of rules) await dx(["iptables", "-w", ...rule], { must: true });
  out(`egress policy in place: ${rules.length} rules; this machine's addresses refused: ${hostIps.join(", ") || "none"}; the dind's gateway ${gateway}`);
  // The host firewall of a server (LOR-816). The model double is the one port opened: it stands for an API on the other side of the uplink, which a container would reach without
  // touching this chain. Every other connection to an address of the dind's host is dropped, as UFW's default drops it on a real one.
  const firewall = firewallRules({ allowTcp: [DOUBLE_PORT] });
  for (const rule of firewall) await dx(["iptables", "-w", ...rule], { must: true });
  out(`host firewall in place: INPUT policy DROP, accepting loopback, established connections and tcp ${DOUBLE_PORT} (the model double); every other new connection to an address of the host is logged and dropped`);
  for (const group of [NFLOG_OUTPUT, NFLOG_FORWARD, NFLOG_INPUT]) {
    await docker(["exec", "-d", name, "sh", "-c", `tcpdump ${tcpdumpArgs(group).join(" ")} >> /tmp/refused-${group}.log 2>/dev/null`], { must: true });
  }
  await new Promise((r) => setTimeout(r, 1500));
}

/** What the two NFLOG readers wrote so far, one entry per group: lines labelled `group:<n> ` for `refusedConnections`. */
async function refusedLines() {
  const lines = [];
  for (const group of [NFLOG_OUTPUT, NFLOG_FORWARD, NFLOG_INPUT]) {
    const r = await dx(["sh", "-c", `cat /tmp/refused-${group}.log 2>/dev/null || true`]);
    lines.push(...r.stdout.split("\n").filter((l) => l.trim() !== "").map((l) => `group:${group} ${l}`));
  }
  return lines;
}

/** Proves the policy is not vacuous before the install runs: a private address is refused (and logged) from the dind and from a container on a bridge, the public internet answers. */
/** The log lines written since the canaries. */
async function newRefusals() {
  return (await refusedLines()).filter((line) => !state.baseline.has(line));
}

const CANARY_NET = "iso-canary-net";
const CANARY_GATEWAY = "172.31.250.1";
const CANARY_PORT = 18999;

/**
 * What the installation did before LOR-816, as a canary: a service of the host's network namespace that listens on the address of a docker bridge's gateway, and a container on that
 * bridge that connects to it. On a server with a firewall the connection is dropped (the host's own address is the host's INPUT chain), which is why the firewall above makes the proof
 * fail an installation that is reached that way. The control (the listener answers from the dind's own host) proves the listener is there, so that the drop is the firewall's.
 */
async function firewallCanary() {
  await dx(["docker", "network", "create", "--subnet", `${CANARY_GATEWAY.replace(/\.1$/, ".0")}/24`, CANARY_NET], { must: true });
  await dx(["docker", "run", "-d", "--name", "iso-canary-holder", "--network", CANARY_NET, servicesImage, "sleep", "120"], { must: true });
  await dx(["docker", "run", "-d", "--name", "iso-canary-listener", "--network", "host", "--user", "1000:1000", servicesImage, "node", "-e", `require("http").createServer((q, r) => r.end("answered")).listen(${CANARY_PORT}, "${CANARY_GATEWAY}")`], { must: true });
  try {
    let control = { stdout: "" };
    for (let i = 0; i < 20 && control.stdout.trim() !== "answered"; i++) {
      control = await dx(["wget", "-T", "2", "-q", "-O", "-", `http://${CANARY_GATEWAY}:${CANARY_PORT}/`]);
      if (control.stdout.trim() !== "answered") await new Promise((r) => setTimeout(r, 500));
    }
    if (control.stdout.trim() !== "answered") throw new ProofFailure("the canary's listener on a bridge's gateway did not answer from the dind's own host");
    const from = await dx(["docker", "run", "--rm", "--network", CANARY_NET, servicesImage, "curl", "-sS", "-m", "4", "-o", "/dev/null", `http://${CANARY_GATEWAY}:${CANARY_PORT}/`]);
    if (from.code === 0) throw new ProofFailure("a container on a bridge reached a listener on that bridge's gateway: the host firewall does not drop a connection to the host's own address");
    out(`  the host firewall drops what the installation used to rely on: a container on a bridge cannot reach a listener on its gateway ${CANARY_GATEWAY}:${CANARY_PORT} (curl exit ${from.code}), though it answers from the dind's own host`);
  } finally {
    await dx(["docker", "rm", "-f", "iso-canary-listener", "iso-canary-holder"]);
    await dx(["docker", "network", "rm", CANARY_NET]);
  }
}

async function canaries() {
  heading("2b. canaries: the policy refuses what it must and the public internet is reachable");
  for (const target of [state.gateway, "10.255.255.1", "100.100.100.100", "192.168.255.254"]) {
    const r = await dx(["wget", "-T", "3", "-q", "-O", "/dev/null", `http://${target}:9/`]);
    if (r.code === 0) throw new ProofFailure(`the dind reached ${target}: the egress policy does not hold`);
  }
  await dx(["docker", "image", "inspect", servicesImage], { must: true });
  const fromContainer = await dx(["docker", "run", "--rm", "--network", "bridge", servicesImage, "curl", "-sS", "-m", "4", "-o", "/dev/null", `http://${state.gateway}:9/`]);
  if (fromContainer.code === 0) throw new ProofFailure("a container on the dind's bridge reached this machine's end of the network: the policy does not hold");
  await firewallCanary();
  await new Promise((r) => setTimeout(r, 1500));
  const lines = await refusedLines();
  const found = refusedConnections(lines);
  const sawOutput = found.some((r) => r.via.startsWith("the host network") && r.dst === state.gateway);
  const sawForward = found.some((r) => r.via.startsWith("a container") && r.dst === state.gateway);
  const sawInput = found.some((r) => r.via.startsWith("the host firewall") && r.dst === CANARY_GATEWAY && r.dstPort === CANARY_PORT);
  if (!sawOutput || !sawForward || !sawInput) throw new ProofFailure(`the refusal log did not record the canaries (dind: ${sawOutput}, container: ${sawForward}, firewall: ${sawInput}); log:\n${lines.join("\n")}`);
  for (const r of found) out(`  refused as intended: ${describeRefusal(r)}`);
  const pub = await dx(["docker", "run", "--rm", "--network", "bridge", servicesImage, "curl", "-sS", "-m", "15", "-o", "/dev/null", "-w", "%{http_code}", "https://registry-1.docker.io/v2/"]);
  if (!/^(200|401)$/.test(pub.stdout.trim())) throw new ProofFailure(`the public internet is not reachable from a container of the dind: ${pub.stdout} ${pub.stderr}`);
  out(`the public internet answers from a container (registry-1.docker.io/v2/ -> ${pub.stdout.trim()})`);
  state.baseline = new Set(lines);
  out(`canaries done; every refusal from here on fails the proof (${lines.length} log lines before this point)`);
}

/** `docker save <ref> | docker exec -i <dind> docker load`. */
async function load(ref) {
  const t0 = Date.now();
  const r = await run("sh", ["-c", `docker save "$1" | docker exec -i "$2" docker load`, "sh", ref, name], { must: true });
  out(`loaded ${ref} (${Math.round((Date.now() - t0) / 1000)} s) ${r.stdout.trim().split("\n").pop()}`);
}

async function loadImages(headImage, browser) {
  heading("3. the images the host would have pulled, and the model double");
  await docker(["image", "inspect", headImage], { must: true }).catch(() => { throw new ProofFailure(`the head's base image ${headImage} is not on this machine: build it with node deploy/fork/base-image.mjs --ensure, or name one with --head-image`); });
  for (const ref of [servicesImage, workerImage, headImage, browser]) await load(ref);
  if (!opts.pull) {
    // What the compose file pins by tag alone can be loaded from this machine's store; a digest pin is pulled from its registry by the dind, since a loaded image has no registry digest.
    const compose = readFileSync(join(REPO, "deploy/compose/compose.yml"), "utf8");
    const refs = [...new Set([...compose.matchAll(/^\s+image:\s+(\S+)\s*$/gm)].map((m) => m[1]).filter((r) => !r.includes("$") && !r.includes("@")))];
    for (const ref of refs) if ((await docker(["image", "inspect", ref])).code === 0) await load(ref);
  }
  await startDouble();
}

async function startDouble() {
  const dir = stageDir("double");
  const aimock = realpathSync(join(REPO, "node_modules/@copilotkit/aimock"));
  cpSync(aimock, join(dir, "aimock"), { recursive: true, dereference: true });
  cpSync(join(REPO, "packages/evals/double/serve.mjs"), join(dir, "serve.mjs"));
  cpSync(join(REPO, "packages/install/isolation-proof/fixtures"), join(dir, "fixtures"), { recursive: true });
  const config = JSON.parse(readFileSync(join(REPO, "packages/install/isolation-proof/aimock.json"), "utf8"));
  writeFileSync(join(dir, "aimock.json"), JSON.stringify({ ...config, host: "0.0.0.0", port: DOUBLE_PORT }, null, 2));
  writeFileSync(join(dir, "Dockerfile"), `FROM ${servicesImage}\nUSER root\nWORKDIR /double\nCOPY . /double\nUSER 1000:1000\nCMD ["node", "/double/serve.mjs", "--port", "${DOUBLE_PORT}", "--aimock", "/double/aimock"]\n`);
  const tarball = await new Promise((resolve, reject) => {
    const tar = spawn("tar", ["-C", dir, "-c", "."], { stdio: ["ignore", "pipe", "inherit"] });
    const chunks = [];
    tar.stdout.on("data", (c) => chunks.push(c));
    tar.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new ProofFailure(`tar exited ${code}`))));
  });
  await new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", name, "docker", "build", "-q", "-t", "iso-double", "-"], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("close", (code) => (code === 0 ? resolve() : reject(new ProofFailure(`building the model double exited ${code}`))));
    child.stdin.end(tarball);
  });
  // The double listens on the dind's own address: every container of the installation reaches it there (the head and the services on the dind's host network, Hindsight and the workers from their bridges), and nothing outside the dind can.
  await dx(["docker", "run", "-d", "--name", "iso-double", "--network", "host", "--init", "iso-double"], { must: true });
  for (let i = 0; i < 30; i++) {
    const logs = await dx(["docker", "logs", "iso-double"]);
    if (/model double listening/.test(logs.stdout + logs.stderr)) break;
    await new Promise((r) => setTimeout(r, 1000));
    if (i === 29) throw new ProofFailure(`the model double did not start: ${logs.stdout}${logs.stderr}`);
  }
  out(`the model double (@copilotkit/aimock) listens on http://${state.dindIp}:${DOUBLE_PORT} inside the dind`);
}

// ---- the install ----------------------------------------------------------------------------------------------------------------------

async function install(headImage) {
  heading(`4. install.sh from zero (preset ${opts.features}, memory ${opts.features === "minimal" || opts["no-memory"] ? "off" : "on"})`);
  await run("docker", ["cp", join(REPO, "deploy/install/install.sh"), `${name}:/root/install.sh`], { must: true });
  // Readable by the installer's user (uid 1000), as a person's own secret file is made to be: the dind is a throwaway and these two values are made for it.
  await dx(["sh", "-c", "umask 022; mkdir -p /root/secrets"], { must: true });
  await dx(["sh", "-c", "umask 022; test -s /root/secrets/admin-password || cat > /root/secrets/admin-password"], { input: `proof-${randomBytes(9).toString("hex")}\n`, must: true });
  await dx(["sh", "-c", "umask 022; test -s /root/secrets/anthropic-key || cat > /root/secrets/anthropic-key"], { input: `double-${randomBytes(9).toString("hex")}\n`, must: true });
  const args = ["sh", "/root/install.sh", "--version", tag, "--head-image", headImage, "--root", ROOT, "--id", TENANT,
    "--domain", "proof.example.test", "--ingress", "none", "--features", opts.features, ...(opts["no-memory"] ? ["--no-memory"] : []),
    "--anthropic-base-url", `http://${state.dindIp}:${DOUBLE_PORT}`, "--anthropic-api-key-file", "/root/secrets/anthropic-key",
    "--admin-email", "admin@example.test", "--admin-password-file", "/root/secrets/admin-password", "--browser-host", "example.com", "--yes"];
  const r = await dx(args, { echo: true });
  if (r.code !== 0) throw new ProofFailure(`install.sh exited ${r.code}`);
  out("install.sh exited 0 (it runs doctor as its last step and fails when doctor does)");
}

let dockerGid = "0";

/** Whether a container of the dind is running, and healthy where its image says how to tell. */
async function settled(container) {
  const r = await dx(["docker", "inspect", "-f", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", container]);
  const [status, health] = r.stdout.trim().split(" ");
  return r.code === 0 && status === "running" && (health === undefined || health === "" || health === "healthy");
}

/**
 * LOR-816: the installation as one whose memory model is on a plan (`isolation-steps.mjs plan`), which is where Hindsight reaches the host and the agents are served from the pool. The
 * subscription proxy is the one thing of it that is a stand-in (it signs in to a person's plan, which a proof has no account of): a container on the dind's host network at the proxy's
 * own port, forwarding the model call to the double. Then render again and bring up what changed, exactly as `assistant up` does, and ask the doctor's path checks.
 */
async function planSetup() {
  let r = await inInstall(["node", "packages/install/isolation-steps.mjs", "plan", "--root", ROOT, "--tenant", TENANT]);
  if (r.code !== 0) throw new ProofFailure("the plan step failed");
  await dx(["docker", "rm", "-f", "iso-stub-proxy"]);
  await dx(["docker", "run", "-d", "--name", "iso-stub-proxy", "--network", "host", "--user", "1000:1000", "-v", `${ROOT}/proof:/proof:ro`, servicesImage, "node", "packages/install/isolation-proof/stub-proxy.mjs", "/proof/stub-proxy.json"], { must: true });
  for (let i = 0; ; i++) {
    const up = await dx(["wget", "-q", "-T", "2", "-O", "-", "http://127.0.0.1:8331/__seen"]);
    if (up.stdout.trim() === "[]") break;
    if (i >= 20) throw new ProofFailure(`the stand-in proxy did not answer: ${up.stdout}${up.stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  out("the stand-in subscription proxy answers on 127.0.0.1:8331 of the dind");
  const state = `${ROOT}/admin/.local/state/assistant/${TENANT}`;
  const compose = `docker compose -f ${ROOT}/product/deploy/compose/compose.yml --project-directory ${state} --env-file ${state}/compose.env`;
  r = await inInstall(["sh", "-c", `node packages/cli/bin/assistant.mjs render all --tenant ${TENANT} && ${compose} up -d --no-deps hindsight hindsight-relay memory-gate dispatch agents-probe docker-guard-agents`]);
  if (r.code !== 0) throw new ProofFailure("rendering again and bringing up what changed failed");
  // What reads the tenant file at its start reads it again; the head is not restarted (nothing of it is asked after this).
  await dx(["docker", "restart", "assistant-memory-gate", "assistant-dispatch", "assistant-settings"], { must: true });
  const wanted = ["assistant-hindsight", "assistant-hindsight-relay", "assistant-memory-gate", "assistant-dispatch", "assistant-agents-probe", "assistant-settings"];
  const deadline = Date.now() + 8 * 60_000;
  for (;;) {
    const states = await Promise.all(wanted.map(async (name) => [name, await settled(name)]));
    if (states.every(([, ok]) => ok)) break;
    if (Date.now() > deadline) throw new ProofFailure(`not settled after 8 minutes: ${states.filter(([, ok]) => !ok).map(([name]) => name).join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  out(`running and healthy: ${wanted.join(", ")}`);
  r = await inInstall(["node", "packages/install/isolation-steps.mjs", "paths", "--root", ROOT, "--tenant", TENANT]);
  if (r.code !== 0) throw new ProofFailure("a path a host firewall cuts was not proved from inside a container");
}
/** A command in a container of the services image with the installation's root, as `install.sh` runs the installer. */
async function inInstall(command, { echo = true } = {}) {
  const args = ["docker", "run", "--rm", "--network", "host", "--user", "1000:1000", "--group-add", dockerGid,
    "-v", `${ROOT}:${ROOT}`, "-v", "/var/run/docker.sock:/var/run/docker.sock",
    "-e", `HOME=${ROOT}/admin`, "-e", `ASSISTANT_SVC_HOME=${ROOT}/home`, "-e", `ASSISTANT_ROOT=${ROOT}`, "-e", `ASSISTANT_REPO_ROOT=${ROOT}/product`,
    servicesImage, ...command];
  return dx(args, { echo });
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

// ---- the assertion on the refusal log ---------------------------------------------------------------------------------------------------

async function assertNoReach() {
  heading("7. the refusal log: nothing the installation did was refused");
  await new Promise((r) => setTimeout(r, 2000));
  const lines = await newRefusals();
  const found = refusedConnections(lines);
  for (const r of found) out(`  REFUSED: ${describeRefusal(r)}`);
  if (found.length > 0) throw new ProofFailure(`${found.length} connection(s) of the installation were refused: it tried to reach outside the public internet`);
  out(`no refused connection after the canaries (${lines.length} log lines read)`);
}

async function injectReach(target) {
  heading(`inject: a container of the installation connects to ${target}`);
  const ip = target === "gateway" ? state.gateway : target;
  const r = await dx(["docker", "exec", "assistant-dispatch", "node", "-e", `require("net").connect({ host: ${JSON.stringify(ip)}, port: 80, timeout: 3000 }).on("error", (e) => { console.log(e.code); process.exit(0); }).on("timeout", () => { console.log("timeout"); process.exit(0); });`]);
  out(`the connection ended with: ${r.stdout.trim() || r.stderr.trim()}`);
}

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
  const refused = refusedConnections(await newRefusals());
  if (refused.length) out(`refused connections:\n${refused.map(describeRefusal).join("\n")}`);
}

// ---- main -----------------------------------------------------------------------------------------------------------------------------

async function main() {
  const headImage = opts["head-image"] ?? defaultBaseImage(REPO);
  out(`isolation proof ${runId}: head ${headImage}, product ${tag}, preset ${opts.features}, steps ${steps.join(",")}`);
  if (opts.attach) {
    if (!opts.tag || (!opts["reuse-images"] && !opts.rebuild)) throw new ProofFailure("--attach needs --tag and --reuse-images (or --rebuild)");
    opts.keep = true;
    const net = JSON.parse((await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", name], { must: true })).stdout);
    const [networkName, attached] = Object.entries(net)[0];
    state.dind = true;
    state.network = networkName;
    state.dindIp = attached.IPAddress;
    state.gateway = attached.Gateway;
    state.baseline = new Set(await refusedLines());
    out(`attached to ${name} (${state.dindIp}); refusals before this point are not read`);
    if (opts.rebuild) {
      opts["reuse-images"] = true; // what is built here under --tag stays: it is the dind's too
      await buildImages(true);
      for (const ref of [servicesImage, workerImage]) await load(ref);
    }
  } else {
    const browser = await buildImages();
    await startDind();
    await loadImages(headImage, browser);
    await canaries();
  }
  await install(headImage);
  dockerGid = (await dx(["stat", "-c", "%g", "/var/run/docker.sock"], { must: true })).stdout.trim();
  heading("5. what a person does with it");
  const stepsToRun = {
    doctor: () => check("doctor --compose", async () => {
      const r = await inInstall(["node", "packages/cli/bin/assistant.mjs", "doctor", "--tenant", TENANT, "--compose", `${ROOT}/product/deploy/compose/compose.yml`]);
      if (r.code !== 0) throw new ProofFailure(`doctor --compose exited ${r.code}`);
    }),
    chat: () => check("chat turn answered by the model double", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "chat", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the chat step failed");
    }),
    plan: () => check("the memory model on a plan: Hindsight's relay and the pool's relay, and every path a host firewall cuts proved from inside a container", planSetup),
    memory: () => check("memory round trip through the gate (Hindsight), its extraction through Hindsight's model relay when the model is on a plan", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "memory", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the memory step failed");
    }),
    handoff: () => check("browser handoff opens the screen route", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "handoff", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the handoff step failed");
    }),
    accounts: () => check("a browser profile's signed-in accounts are detected and kept current", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "accounts", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the accounts step failed");
    }),
    "profile-wizard": () => check("the browser wizard: a profile, a screen handoff on a web address, cookies for two sites detected, confirmed, a cancelled one removed", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "profile-wizard", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the profile-wizard step failed");
    }),
    "repo-task": () => check("repo task on a public repository, run by the stub agent", async () => {
      const r = await inInstall(["node", "packages/install/isolation-steps.mjs", "repo-task", "--root", ROOT, "--tenant", TENANT]);
      if (r.code !== 0) throw new ProofFailure("the repo-task step failed");
    }),
  };
  for (const s of steps) await stepsToRun[s]();
  if (opts["inject-reach"]) await injectReach(opts["inject-reach"]);
  await check("no reach outside", assertNoReach);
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
  logFile?.end();
  process.exit(failure ? 1 : 0);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => void finish(new ProofFailure(`interrupted by ${signal}`)));
main().then(() => finish(null), (e) => finish(e));
